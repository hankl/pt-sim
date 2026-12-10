import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BIDS,
  NETWORK,
  RESERVE,
  SYSTEM,
  UNIT_TECH,
  buildCommitment,
  buildNodeStack,
  clearBaseAuction,
  clearSpot,
  coalInjectionBounds,
  marginalPriceX10,
  optimizeSplit,
  settleDay,
  stackCostYuan,
  systemLoadMwh,
  validateGenBid,
  type GenBid,
  type SpotUnit,
} from '../src/index.js';

function mkUnit(kind: 'COAL' | 'GAS', i: number): { unit: SpotUnit; bid: GenBid } {
  const t = UNIT_TECH[kind];
  const node = kind === 'COAL' ? 2 : 1;
  const segs = DEFAULT_BIDS[kind].map((s) => ({ endMw: s.endMw, priceX10: s.priceX10 }));
  return {
    unit: {
      unitId: `${kind}-${i}`,
      node,
      kind,
      minMw: t.minMw,
      maxMw: t.maxMw,
      rampUpMwPerInterval: t.rampUpMwPerMin * 15,
      rampDownMwPerInterval: t.rampDownMwPerMin * 15,
      minUpIntervals: t.minUpMin / 15,
      minDownIntervals: t.minDownMin / 15,
      startupCostYuan: t.startupCostYuan,
      initialOn: kind === 'COAL',
      initialMw: kind === 'COAL' ? 240 : 0,
      initialElapsedIntervals: t.minUpMin / 15,
      compensationYuan: t.startupCostYuan,
    },
    bid: { unitId: `${kind}-${i}`, node, kind, segments: segs },
  };
}

const fleet = [
  ...Array.from({ length: SYSTEM.teamsPerSide }, (_, i) => mkUnit('COAL', i)),
  ...Array.from({ length: SYSTEM.teamsPerSide }, (_, i) => mkUnit('GAS', i)),
];
const units = fleet.map((x) => x.unit);
const bids = fleet.map((x) => x.bid);
/** 系统实时负荷（MW）= 单负荷 MWh/15min × 27 ÷ 0.25 */
const loadMw = systemLoadMwh().map((v) => v / 0.25);

const commitment = buildCommitment(units, bids, loadMw, {});
const result = clearSpot(units, bids, loadMw, { commitment });

describe('日前报价校验（指南表 9）', () => {
  it('公告默认报价合法', () => {
    expect(validateGenBid(bids[0]!)).toEqual([]);
    expect(validateGenBid(bids[30]!)).toEqual([]);
  });

  it('末段出力不等于有效最大出力 → 违规', () => {
    const bad: GenBid = { ...bids[0]!, segments: bids[0]!.segments.slice(0, 2) };
    expect(validateGenBid(bad).map((v) => v.code)).toContain('SEG_QTY_MIN');
  });

  it('首段结束出力低于最小技术出力 → 违规', () => {
    const bad: GenBid = {
      ...bids[0]!,
      segments: [{ endMw: 200, priceX10: 3_000 }, { endMw: 600, priceX10: 3_500 }],
    };
    expect(validateGenBid(bad).map((v) => v.code)).toContain('SEG_QTY_MIN');
  });

  it('价格递减 → 违规', () => {
    const bad: GenBid = {
      ...bids[0]!,
      segments: [{ endMw: 240, priceX10: 3_500 }, { endMw: 600, priceX10: 3_000 }],
    };
    expect(validateGenBid(bad).map((v) => v.code)).toContain('SEG_ORDER');
  });
});

describe('机组组合', () => {
  it('高峰容量不足 → 启动 2 台燃机（16,200 + 500 备用 > 16,200）', () => {
    const started = Object.entries(commitment.startups).filter(([, n]) => n > 0);
    expect(started).toHaveLength(2);
    expect(started.every(([id]) => id.startsWith('GAS'))).toBe(true);
    expect(commitment.infeasibleHours).toEqual([]);
  });

  it('煤机初始已开机且最短开机时间已满足 → 当日不新启、也不停机', () => {
    const coalStarted = Object.entries(commitment.startups).filter(([id, n]) => id.startsWith('COAL') && n > 0);
    expect(coalStarted).toEqual([]);
    const coalOn = commitment.on['COAL-0']!;
    expect(coalOn.every((x) => x)).toBe(true);
  });

  it('燃机只在高峰时段开机，且满足最小开机时间 2 小时', () => {
    const on = commitment.on['GAS-0']!;
    expect(on.some((x) => x)).toBe(true);
    // 每个连续开机段长度 ≥ 8 个时段（120 min）
    let run = 0;
    for (const v of on) {
      if (v) run += 1;
      else {
        if (run > 0) expect(run).toBeGreaterThanOrEqual(8);
        run = 0;
      }
    }
    if (run > 0) expect(run).toBeGreaterThanOrEqual(8);
  });
});

describe('出清结果与安全校核', () => {
  it('每时段出力之和等于负荷', () => {
    for (const iv of result.intervals) {
      const total = Object.values(iv.outputMw).reduce((a, b) => a + b, 0);
      expect(total).toBeCloseTo(iv.loadMw, 4);
    }
  });

  it('已开机组出力在 [最小技术出力, 有效最大出力] 内，停机机组出力为 0', () => {
    for (const iv of result.intervals) {
      for (const u of units) {
        const p = iv.outputMw[u.unitId]!;
        if (commitment.on[u.unitId]![iv.index]) {
          expect(p).toBeGreaterThanOrEqual(u.minMw - 1e-6);
          expect(p).toBeLessThanOrEqual(u.maxMw + 1e-6);
        } else {
          expect(p).toBe(0);
        }
      }
    }
  });

  it('备用与爬坡校核通过，线路不越限', () => {
    expect(result.checks.reserveUpOk).toBe(true);
    expect(result.checks.reserveDownOk).toBe(true);
    expect(result.checks.rampOk).toBe(true);
    expect(result.checks.infeasibleIntervals).toEqual([]);
    expect(result.checks.maxFlowMw['L23']!).toBeLessThanOrEqual(NETWORK.lines[1]!.limitMw + 1e-6);
    expect(result.checks.maxFlowMw['L13']!).toBeLessThanOrEqual(NETWORK.lines[2]!.limitMw + 1e-6);
  });
});

describe('电价', () => {
  it('低谷统一价 = 煤机边际段报价 320 元/MWh（燃气未开）', () => {
    const iv = result.intervals[16]!; // 04:00 谷段
    expect(iv.uniformPriceC).toBe(32_000);
    expect(iv.congested).toBe(false);
  });

  it('高峰 L23 阻塞：节点 2 < 参考节点 < 节点 3', () => {
    const iv = result.intervals[72]!; // 18:00 峰值 16,200 MW
    expect(iv.loadMw).toBe(16_200);
    expect(iv.congested).toBe(true);
    expect(iv.binding?.lineId).toBe('L23');
    expect(iv.nodePriceC[2]).toBe(35_000); // 煤机边际段 350
    expect(iv.nodePriceC[1]).toBe(42_500); // 燃机边际段 425
    // LMP₃ = 2λ − MCc = 2×425 − 350 = 500
    expect(iv.nodePriceC[3]).toBe(50_000);
    // 统一价 = 按出清电量加权 = (350×15,533.33 + 425×666.67)/16,200
    expect(iv.uniformPriceC).toBe(35_309);
  });

  it('关闭网络后退化为全系统统一价（无阻塞）', () => {
    const flat = clearSpot(units, bids, loadMw, { commitment, network: false });
    expect(flat.mode).toBe('STACK');
    expect(flat.intervals.every((iv) => !iv.congested)).toBe(true);
    expect(flat.intervals[72]!.uniformPriceC).toBe(35_000);
    expect(flat.intervals[72]!.nodePriceC[3]).toBe(35_000);
  });

  it('出清可复现（同一输入两次结果一致）', () => {
    const again = clearSpot(units, bids, loadMw, { commitment });
    expect(again.intervals.map((i) => i.uniformPriceC)).toEqual(result.intervals.map((i) => i.uniformPriceC));
  });
});

describe('网络降维', () => {
  it('峰值 16,200 MW 时煤机总出力上限 15,533.33 MW（L23 限额 11,900）', () => {
    // hi = L23 限额 / PTDF(L23→节点2) − 系统负荷 = 11,900 / 0.375 − 16,200
    const b = coalInjectionBounds(SYSTEM.peakLoadMw);
    expect(b.hiMw).toBeCloseTo(15_533.3333, 3);
    expect(b.byLine.find((x) => x.lineId === 'L23')!.hiMw).toBeCloseTo(15_533.3333, 3);
  });

  it('低谷 9,007.2 MW 时网络不构成约束', () => {
    const b = coalInjectionBounds(SYSTEM.valleyLoadMw);
    expect(b.loMw).toBeLessThan(7_200);
    expect(b.hiMw).toBeGreaterThan(SYSTEM.peakLoadMw);
  });
});

describe('1 维最优分配（optimizeSplit）', () => {
  const committed = new Set(['C1', 'C2', 'G1']);
  const testBids: GenBid[] = [
    { unitId: 'C1', node: 2, kind: 'COAL', segments: [{ endMw: 240, priceX10: 3_000 }, { endMw: 600, priceX10: 4_000 }] },
    { unitId: 'C2', node: 2, kind: 'COAL', segments: [{ endMw: 240, priceX10: 3_000 }, { endMw: 600, priceX10: 4_000 }] },
    { unitId: 'G1', node: 1, kind: 'GAS', segments: [{ endMw: 80, priceX10: 3_500 }, { endMw: 400, priceX10: 5_000 }] },
  ];
  const coal = buildNodeStack(testBids, committed, 2, 8_000);
  const gas = buildNodeStack(testBids, committed, 1, 8_000);

  it('无网络约束时按边际成本相等分配：煤机全部用满后再由燃气补足', () => {
    // 1,300 MW：煤机上限 1,200，余 100 由燃气
    const s = optimizeSplit(1_300, coal, gas, null)!;
    expect(s.coalMw).toBeCloseTo(1_200, 6);
    expect(s.gasMw).toBeCloseTo(100, 6);
  });

  it('网络上限生效时煤机被卡住，燃气补位', () => {
    const s = optimizeSplit(1_300, coal, gas, { loMw: -Infinity, hiMw: 1_000, byLine: [] })!;
    expect(s.coalMw).toBeCloseTo(1_000, 6);
    expect(s.gasMw).toBeCloseTo(300, 6);
  });

  it('成本随出力单调递增；边际价取「下一个可选段」的报价', () => {
    expect(stackCostYuan(coal, 900)).toBeGreaterThan(stackCostYuan(coal, 600));
    expect(stackCostYuan(coal, 600)).toBeGreaterThan(stackCostYuan(coal, 480));
    // 处于最小出力（480）时，再增加 1 MW 的成本是可选首段的价格
    expect(marginalPriceX10(coal, 480)).toBe(4_000);
    expect(marginalPriceX10(coal, 900)).toBe(4_000);
  });

  it('已开机组的强制最小出力高于负荷时不可行（返回 null）', () => {
    // 2 台煤机已开 → 最小出力合计 480 MW，负荷 50 MW 压不下去
    expect(optimizeSplit(50, coal, gas, null)).toBeNull();
    expect(RESERVE.upMw).toBe(500);
  });
});

describe('现货 · 属性测试', () => {
  it('任意负荷曲线下出力守恒且线路不越限', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 9_000, max: SYSTEM.peakLoadMw }), { minLength: 96, maxLength: 96 }),
        (loads) => {
          const r = clearSpot(units, bids, loads, {});
          for (const iv of r.intervals) {
            const total = Object.values(iv.outputMw).reduce((a, b) => a + b, 0);
            expect(total).toBeCloseTo(iv.loadMw, 3);
          }
          expect(r.checks.maxFlowMw['L23']!).toBeLessThanOrEqual(NETWORK.lines[1]!.limitMw + 1e-6);
          expect(r.checks.maxFlowMw['L13']!).toBeLessThanOrEqual(NETWORK.lines[2]!.limitMw + 1e-6);
          expect(r.checks.maxFlowMw['L12']!).toBeLessThanOrEqual(NETWORK.lines[0]!.limitMw + 1e-6);
        },
      ),
      { numRuns: 15 },
    );
  });

  it('统一价随负荷单调不减', () => {
    const r = clearSpot(units, bids, [...new Array(48).fill(8_000), ...new Array(48).fill(12_000)], {});
    // 低谷在前 48 点、高峰在后 48 点
    const valley = r.intervals.slice(0, 48).map((i) => i.uniformPriceC);
    const peak = r.intervals.slice(48).map((i) => i.uniformPriceC);
    expect(Math.min(...peak)).toBeGreaterThanOrEqual(Math.min(...valley));
  });
});

describe('全链路：中长期 → 现货 → 结算', () => {
  it('三条链路衔接后账本仍闭环', () => {
    const decls = [
      ...units
        .filter((u) => u.kind === 'COAL')
        .map((u) => ({
          resourceId: u.unitId,
          side: 'SELL' as const,
          segments: DEFAULT_BIDS.COAL.map((s, i) => ({ qty: 2_880, priceX10: s.priceX10 })),
        })),
      {
        resourceId: 'LOAD-ALL',
        side: 'BUY' as const,
        segments: [{ qty: 200_000, priceX10: 4_200 }],
      },
    ];
    const auction = clearBaseAuction({ declarations: decls });
    const contractPrice = auction.priceC!;

    const genInputs = units
      .filter((u) => u.kind === 'COAL')
      .map((u) => {
        const fill = auction.fills.find((f) => f.resourceId === u.unitId);
        const perInterval = fill ? Math.floor((fill.qty * 1_000_000) / 96) : 0;
        return {
          resourceId: u.unitId,
          teamId: u.unitId,
          kind: u.kind,
          node: u.node,
          contracts: perInterval > 0 ? [{ interval: 0, qtyU: perInterval, priceC: contractPrice, naturalSign: 1 as const }] : [],
          daU: result.intervals.map((iv) => Math.round((iv.outputMw[u.unitId] ?? 0) * 0.25 * 1e6)),
          rtU: result.intervals.map((iv) => Math.round((iv.outputMw[u.unitId] ?? 0) * 0.25 * 1e6)),
          daNodePriceC: result.intervals.map((iv) => iv.nodePriceC[u.node] ?? 0),
          daUniformPriceC: result.intervals.map((iv) => iv.uniformPriceC),
          rtNodePriceC: result.intervals.map((iv) => iv.nodePriceC[u.node] ?? 0),
          rtUniformPriceC: result.intervals.map((iv) => iv.uniformPriceC),
          startupCount: result.startups[u.unitId] ?? 0,
        };
      });
    const loadInput = {
      resourceId: 'LOAD-ALL',
      teamId: 'RET',
      kind: 'LOAD' as const,
      node: 3,
      contracts: [{ interval: 0, qtyU: 200_000 * 1_000_000, priceC: contractPrice, naturalSign: 1 as const }],
      daU: result.intervals.map((iv) => Math.round(iv.loadMw * 0.25 * 1e6)),
      rtU: result.intervals.map((iv) => Math.round(iv.loadMw * 0.25 * 1e6)),
      daNodePriceC: result.intervals.map((iv) => iv.uniformPriceC),
      daUniformPriceC: result.intervals.map((iv) => iv.uniformPriceC),
      rtNodePriceC: result.intervals.map((iv) => iv.uniformPriceC),
      rtUniformPriceC: result.intervals.map((iv) => iv.uniformPriceC),
      startupCount: 0,
    };
    const out = settleDay([...genInputs, loadInput]);
    expect(out.checks.balanced).toBe(true);
    // 27 台煤机账单 + 1 个汇总负荷账单
    expect(out.bills).toHaveLength(SYSTEM.teamsPerSide + 1);
    // 售电商平均购电成本应落在现货价区间内
    const ret = out.bills.find((b) => b.resourceId === 'LOAD-ALL')!;
    expect(ret.totals.avgPurchasePriceYuan!).toBeGreaterThan(200);
    expect(ret.totals.avgPurchasePriceYuan!).toBeLessThan(800);
  });
});
