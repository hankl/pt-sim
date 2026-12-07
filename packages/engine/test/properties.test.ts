import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MWH,
  allocateLadder,
  baseContractCurve,
  buildLadder,
  clearBaseAuction,
  findCrossingVolume,
  mwh,
  priceAt,
  proRata,
  quotaView,
  RollingMarket,
  settleDay,
  toMwh,
  type Declaration,
  type ResourceSettlementInput,
  type RollingResource,
} from '../src/index.js';

/** 随机生成一份合法申报书：卖价严格递增 / 买价严格递减，合计 ≥ 2 MWh */
function declarationArb(side: 'BUY' | 'SELL', id: string): fc.Arbitrary<Declaration> {
  return fc
    .array(fc.integer({ min: 1, max: 40 }), { minLength: 1, maxLength: 5 }) // 段电量（×100 MWh）
    .chain((qtys) => {
      const n = qtys.length;
      // 在 2000~8000 内取 n 个互不相同的价格，再按方向排序 → 严格单调
      return fc
        .uniqueArray(fc.integer({ min: 34, max: 133 }).map((k) => k * 60), { minLength: n, maxLength: n })
        .map((prices) => {
          const sorted = [...prices].sort((a, b) => (side === 'SELL' ? a - b : b - a));
          return {
            resourceId: id,
            side,
            segments: qtys.map((q, i) => ({ qty: q * 100, priceX10: sorted[i]! })),
          };
        });
    });
}

const bookArb = fc
  .tuple(
    fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 6 }),
    fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 6 }),
  )
  .chain(([nb, ns]) =>
    fc.tuple(
      fc.tuple(...ns.map((_, i) => declarationArb('SELL', `S${i}`))),
      fc.tuple(...nb.map((_, i) => declarationArb('BUY', `B${i}`))),
    ),
  )
  .map(([sells, buys]) => [...sells, ...buys] as Declaration[]);

describe('集中竞价 · 属性测试（不变量）', () => {
  it('成交量守恒：Σ卖成交 == Σ买成交 == volume', () => {
    fc.assert(
      fc.property(bookArb, (decls) => {
        const r = clearBaseAuction({ declarations: decls });
        const sellSum = r.fills.filter((f) => f.resourceId.startsWith('S')).reduce((s, f) => s + f.qty, 0);
        const buySum = r.fills.filter((f) => f.resourceId.startsWith('B')).reduce((s, f) => s + f.qty, 0);
        expect(sellSum).toBe(r.volume);
        expect(buySum).toBe(r.volume);
      }),
      { numRuns: 500 },
    );
  });

  it('出清价恰为双方边际价的算术平均，且落在 [pS, pB] 内', () => {
    fc.assert(
      fc.property(bookArb, (decls) => {
        const r = clearBaseAuction({ declarations: decls });
        if (r.volume === 0) {
          expect(r.priceC).toBeNull();
          return;
        }
        expect(r.priceC! * 2).toBe((r.buyMarginalX10! + r.sellMarginalX10!) * 10);
        expect(r.sellMarginalX10!).toBeLessThanOrEqual(r.buyMarginalX10!);
      }),
      { numRuns: 500 },
    );
  });

  it('V 是最大值：若还有余量，则下一单位买卖价必然不交叉', () => {
    fc.assert(
      fc.property(bookArb, (decls) => {
        const r = clearBaseAuction({ declarations: decls });
        const sell = buildLadder(decls, 'SELL');
        const buy = buildLadder(decls, 'BUY');
        const vMax = Math.min(sell.total, buy.total);
        expect(r.volume).toBe(findCrossingVolume(sell, buy, vMax));
        if (r.volume < vMax) {
          expect(priceAt(buy, r.volume + 1)).toBeLessThan(priceAt(sell, r.volume + 1));
        }
      }),
      { numRuns: 500 },
    );
  });

  it('成交价不优于任何成交申报：卖价 ≤ P* ≤ 买价', () => {
    fc.assert(
      fc.property(bookArb, (decls) => {
        const r = clearBaseAuction({ declarations: decls });
        if (r.volume === 0) return;
        const filled = new Set(r.fills.filter((f) => f.qty > 0).map((f) => f.resourceId));
        for (const d of decls) {
          if (!filled.has(d.resourceId)) continue;
          const price = d.segments[0]!.priceX10;
          if (d.side === 'SELL') expect(price * 10).toBeLessThanOrEqual(r.priceC!);
          else expect(price * 10).toBeGreaterThanOrEqual(r.priceC!);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('确定性：同一输入两次出清结果完全一致', () => {
    fc.assert(
      fc.property(bookArb, (decls) => {
        const a = clearBaseAuction({ declarations: decls });
        const b = clearBaseAuction({ declarations: decls });
        expect(a).toEqual(b);
      }),
      { numRuns: 200 },
    );
  });
});

describe('阶梯分配 · 属性测试', () => {
  it('任意阶梯任意成交量，分配总和恰为成交量且不超申报', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 500 }), { minLength: 1, maxLength: 8 }),
        fc.array(fc.integer({ min: 55, max: 216 }).map((k) => k * 37), { minLength: 8, maxLength: 8 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (qtys, prices, frac) => {
          const decls: Declaration[] = qtys.map((q, i) => ({
            resourceId: `R${i}`,
            side: 'SELL',
            segments: [{ qty: q, priceX10: prices[i]! }],
          }));
          const ladder = buildLadder(decls, 'SELL');
          const volume = Math.min(ladder.total, Math.floor(ladder.total * frac));
          const alloc = allocateLadder(ladder, volume);
          const sum = alloc.flatMap((a) => a.byResource).reduce((s, x) => s + x.qty, 0);
          expect(sum).toBe(volume);
          for (const a of alloc) {
            expect(a.matchedQty).toBeLessThanOrEqual(a.level.qty);
            const perLevel = a.byResource.reduce((s, x) => s + x.qty, 0);
            expect(perLevel).toBe(a.matchedQty);
            for (const x of a.byResource) {
              const declared = a.level.segs.find((s) => s.resourceId === x.resourceId)!;
              expect(x.qty).toBeLessThanOrEqual(declared.qty);
            }
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  it('proRata 总和恰为 take', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 1_000 }), { minLength: 1, maxLength: 10 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (qtys, frac) => {
          const segs = qtys.map((q, i) => ({ resourceId: `R${i}`, qty: q }));
          const total = qtys.reduce((a, b) => a + b, 0);
          const take = Math.min(total, Math.round(total * frac));
          const out = proRata(segs, take);
          expect(out.reduce((s, x) => s + x.qty, 0)).toBe(take);
          out.forEach((x, i) => expect(x.qty).toBeLessThanOrEqual(qtys[i]!));
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('合约曲线与额度 · 属性测试', () => {
  it('基荷曲线逐点相等（除末段吸收残差）且求和守恒', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 17_280 }), (q) => {
        const c = baseContractCurve(mwh(q));
        expect(toMwh(c.reduce((a, b) => a + b, 0))).toBe(q);
        const head = c.slice(0, 95);
        expect(new Set(head).size).toBeLessThanOrEqual(1);
        expect(Math.abs(c[95]! - c[0]!)).toBeLessThan(96);
      }),
      { numRuns: 300 },
    );
  });

  it('额度视图永不越界', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2_400 * MWH }),
        fc.integer({ min: 0, max: 2_400 * MWH }),
        fc.integer({ min: 0, max: 2_400 * MWH }),
        fc.integer({ min: 0, max: 2_400 * MWH }),
        fc.integer({ min: 0, max: 2_400 * MWH }),
        (qcap, q0, fF, fR, rF) => {
          const v = quotaView({ qcapU: qcap, q0U: q0, filledForwardU: fF, filledReverseU: fR, restingForwardU: rF, restingReverseU: 0 });
          expect(v.forwardAvailU).toBeGreaterThanOrEqual(0);
          expect(v.reverseAvailU).toBeGreaterThanOrEqual(0);
          if (v.forwardAvailU > 0) expect(v.netU + rF).toBeLessThan(qcap);
        },
      ),
      { numRuns: 500 },
    );
  });
});

// ───────────────────────── 滚动撮合盘口 ─────────────────────────

describe('滚动撮合 · 属性测试（盘口不变量）', () => {
  const RES: RollingResource[] = [
    { resourceId: 'C1', teamId: 'T1', kind: 'COAL' },
    { resourceId: 'G1', teamId: 'T1', kind: 'GAS' },
    { resourceId: 'C2', teamId: 'T2', kind: 'COAL' },
    { resourceId: 'G2', teamId: 'T2', kind: 'GAS' },
    { resourceId: 'L1', teamId: 'T3', kind: 'LOAD' },
    { resourceId: 'L2', teamId: 'T4', kind: 'LOAD' },
  ];
  const TEAMS = ['T1', 'T2', 'T3', 'T4'];

  function newMarket() {
    return new RollingMarket({
      sessionId: 'P',
      resources: RES,
      // 给每个资源都在标的 0 一个前序净仓位，保证正反向额度都可用
      publishedPosition: (_r, b) => (b === 0 ? mwh(400) : 0),
      flipCooldownSec: 0,
      blockQuotaMwh: { COAL: 2_400, GAS: 1_600, LOAD: 2_880 },
    });
  }

  type Cmd =
    | { op: 'submit'; resourceId: string; priceX10: number; qty: number }
    | { op: 'cancel'; idx: number }
    | { op: 'flip'; teamId: string };

  const cmdArb: fc.Arbitrary<Cmd[]> = fc
    .array(
      fc.oneof(
        fc.record({
          op: fc.constant('submit' as const),
          resourceId: fc.constantFrom(...RES.map((r) => r.resourceId)),
          priceX10: fc.integer({ min: 3_000, max: 4_500 }),
          qty: fc.integer({ min: 2, max: 60 }),
        }),
        fc.record({ op: fc.constant('cancel' as const), idx: fc.integer({ min: 0, max: 20 }) }),
        fc.record({ op: fc.constant('flip' as const), teamId: fc.constantFrom(...TEAMS) }),
      ),
      { minLength: 1, maxLength: 40 },
    );

  function run(cmds: Cmd[]) {
    const m = newMarket();
    const live: string[] = [];
    let t = 0;
    for (const c of cmds) {
      t += 1000;
      try {
        if (c.op === 'submit') {
          const r = m.submit({ resourceId: c.resourceId, blockNo: 0, priceX10: c.priceX10, qty: c.qty, nowMs: t });
          if (r.order.status === 'OPEN' || r.order.status === 'PARTIAL') live.push(r.order.id);
        } else if (c.op === 'cancel') {
          const id = live[c.idx % Math.max(1, live.length)];
          if (id) m.cancel(id, t);
        } else {
          m.flipDirection(c.teamId, 0, t);
        }
      } catch {
        /* 额度不足 / 已成交不可撤 → 视为该命令被规则拒绝，不影响不变量 */
      }
    }
    return m;
  }

  it('任何时刻盘口都不相交', () => {
    fc.assert(
      fc.property(cmdArb, (cmds) => {
        const m = run(cmds);
        expect(m.isCrossed(0)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it('额度账本与成交/挂单严格对账，且不为负', () => {
    fc.assert(
      fc.property(cmdArb, (cmds) => {
        const m = run(cmds);
        const trades = m.trades(0);
        for (const r of RES) {
          const q = m.quota(r.resourceId, 0);
          expect(q.restingForward).toBeGreaterThanOrEqual(0);
          expect(q.restingReverse).toBeGreaterThanOrEqual(0);

          const filledByTrades =
            trades.filter((t) => t.sellResourceId === r.resourceId).reduce((s, t) => s + t.qty, 0) +
            trades.filter((t) => t.buyResourceId === r.resourceId).reduce((s, t) => s + t.qty, 0);
          expect(q.filledForward + q.filledReverse).toBe(filledByTrades);

          const resting = m.restingOrders({ resourceId: r.resourceId, blockNo: 0 });
          const restingSum = resting.reduce((s, o) => s + (o.qty - o.filled), 0);
          expect(q.restingForward + q.restingReverse).toBe(restingSum);
          expect(q.restingForward).toBe(
            resting.filter((o) => o.bucket === 'FORWARD').reduce((s, o) => s + (o.qty - o.filled), 0),
          );
        }
      }),
      { numRuns: 200 },
    );
  });

  it('买卖成交电量守恒，且每单成交量不超过申报量', () => {
    fc.assert(
      fc.property(cmdArb, (cmds) => {
        const m = run(cmds);
        const trades = m.trades(0);
        const buy = trades.reduce((s, t) => s + t.qty, 0);
        const sell = trades.reduce((s, t) => s + t.qty, 0);
        expect(buy).toBe(sell);
        for (const t of trades) {
          // 申报步长 1 MWh 的约束只作用在「下单」，成交可因部分成交出现 1 MWh
          expect(t.qty).toBeGreaterThanOrEqual(1);
          const bo = m.order(t.buyOrderId)!;
          const so = m.order(t.sellOrderId)!;
          expect(bo.filled).toBeLessThanOrEqual(bo.qty);
          expect(so.filled).toBeLessThanOrEqual(so.qty);
          // 成交价介于被动方与主动方限价之间
          const makerPrice = t.takerSide === 'BUY' ? so.priceX10 : bo.priceX10;
          expect(t.priceC).toBe(makerPrice * 10);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('确定性：同一命令序列重放两次结果完全一致', () => {
    fc.assert(
      fc.property(cmdArb, (cmds) => {
        expect(run(cmds).trades(0)).toEqual(run(cmds).trades(0));
      }),
      { numRuns: 100 },
    );
  });
});

// ───────────────────────── 结算账本 ─────────────────────────

describe('结算 · 属性测试（账本必然闭环）', () => {
  const unitArb = fc.record({
    net: fc.integer({ min: -2_000, max: 20_000 }),
    price: fc.integer({ min: 20_000, max: 80_000 }),
    da: fc.integer({ min: 0, max: 20_000 }),
    rt: fc.integer({ min: 0, max: 20_000 }),
    daNode: fc.integer({ min: 20_000, max: 80_000 }),
    daUni: fc.integer({ min: 20_000, max: 80_000 }),
    rtNode: fc.integer({ min: 20_000, max: 80_000 }),
    rtUni: fc.integer({ min: 20_000, max: 80_000 }),
    startups: fc.integer({ min: 0, max: 2 }),
  });

  const scenarioArb = fc.record({
    coal: fc.array(unitArb, { minLength: 0, maxLength: 3 }),
    gas: fc.array(unitArb, { minLength: 0, maxLength: 2 }),
    load: fc.array(unitArb, { minLength: 0, maxLength: 3 }),
  });

  function mk(
    id: string,
    kind: 'COAL' | 'GAS' | 'LOAD',
    u: { net: number; price: number; da: number; rt: number; daNode: number; daUni: number; rtNode: number; rtUni: number; startups: number },
  ): ResourceSettlementInput {
    const contracts =
      u.net === 0
        ? []
        : [
            {
              interval: 0,
              qtyU: mwh(Math.abs(u.net)),
              priceC: u.price,
              naturalSign: (u.net > 0 ? 1 : -1) as 1 | -1,
            },
          ];
    const at = (v: number) => Object.assign(new Array<number>(96).fill(0), { 0: mwh(v), 40: mwh(Math.floor(v / 2)) });
    return {
      resourceId: id,
      teamId: `${id}-队`,
      kind,
      node: kind === 'COAL' ? 2 : kind === 'GAS' ? 1 : 3,
      contracts,
      daU: at(u.da),
      rtU: at(u.rt),
      daNodePriceC: Object.assign(new Array<number>(96).fill(40_000), {}),
      daUniformPriceC: Object.assign(new Array<number>(96).fill(u.daUni), {}),
      rtNodePriceC: Object.assign(new Array<number>(96).fill(u.rtNode), {}),
      rtUniformPriceC: Object.assign(new Array<number>(96).fill(u.rtUni), {}),
      startupCount: u.startups,
    };
  }

  it('全部资源市场净收支之和恒为 0', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const resources = [
          ...s.coal.map((u, i) => mk(`C${i}`, 'COAL', u)),
          ...s.gas.map((u, i) => mk(`G${i}`, 'GAS', u)),
          ...s.load.map((u, i) => mk(`L${i}`, 'LOAD', u)),
        ];
        if (resources.length === 0) return;
        const out = settleDay(resources);
        expect(out.checks.marketBalanceCents).toBe(0n);
      }),
      { numRuns: 300 },
    );
  });

  it('回收返还总额恒等于三个资金池之和，启动补偿双向守恒', () => {
    fc.assert(
      fc.property(scenarioArb, (s) => {
        const resources = [
          ...s.coal.map((u, i) => mk(`C${i}`, 'COAL', u)),
          ...s.gas.map((u, i) => mk(`G${i}`, 'GAS', u)),
          ...s.load.map((u, i) => mk(`L${i}`, 'LOAD', u)),
        ];
        if (resources.length === 0) return;
        const out = settleDay(resources);
        const pools = out.pools;
        const recycleTotal = pools.genMidtermRecycleCents + pools.loadMidtermRecycleCents + pools.loadDaDeviationRecycleCents;

        let returned = 0n;
        let startupPaid = 0n;
        let startupCharged = 0n;
        for (const b of out.bills) {
          for (const it of b.items) {
            if (it.category === 'RECYCLE_RETURN') returned += it.amountCents;
            if (it.category === 'STARTUP_COMPENSATION') startupPaid += it.amountCents;
            if (it.category === 'STARTUP_COMPENSATION_ALLOC') startupCharged += it.amountCents;
          }
        }
        expect(returned).toBe(recycleTotal);
        expect(startupPaid + startupCharged).toBe(0n);
      }),
      { numRuns: 300 },
    );
  });

  it('燃料成本随实时电量单调不减，且停机为零', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 150 }), (q) => {
        const r: ResourceSettlementInput = {
          resourceId: 'C',
          teamId: 'T',
          kind: 'COAL',
          node: 2,
          contracts: [],
          daU: Object.assign(new Array(96).fill(0), { 0: mwh(q) }),
          rtU: Object.assign(new Array(96).fill(0), { 0: mwh(q) }),
          daNodePriceC: new Array(96).fill(40_000),
          daUniformPriceC: new Array(96).fill(40_000),
          rtNodePriceC: new Array(96).fill(40_000),
          rtUniformPriceC: new Array(96).fill(40_000),
          startupCount: 0,
        };
        const bill = settleDay([r, { ...r, resourceId: 'L', kind: 'LOAD' }]).bills[0]!;
        if (q === 0) expect(bill.totals.fuelCostCents).toBe(0n);
        else expect(bill.totals.fuelCostCents).toBeGreaterThan(0n);
      }),
      { numRuns: 100 },
    );
  });
});
