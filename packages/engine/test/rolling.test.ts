import { describe, expect, it } from 'vitest';
import {
  MWH,
  RollingMarket,
  fmtPrice,
  mwh,
  type RollingResource,
} from '../src/index.js';

/** 3 个发电商（各煤+燃）+ 3 个售电商，标的 0~5 */
const resources: RollingResource[] = [
  { resourceId: '煤A', teamId: 'T_A', kind: 'COAL' },
  { resourceId: '燃A', teamId: 'T_A', kind: 'GAS' },
  { resourceId: '煤B', teamId: 'T_B', kind: 'COAL' },
  { resourceId: '燃B', teamId: 'T_B', kind: 'GAS' },
  { resourceId: '煤C', teamId: 'T_C', kind: 'COAL' },
  { resourceId: '燃C', teamId: 'T_C', kind: 'GAS' },
  { resourceId: '荷X', teamId: 'T_X', kind: 'LOAD' },
  { resourceId: '荷Y', teamId: 'T_Y', kind: 'LOAD' },
];

/** 基荷已发布净仓位：煤A 在标的2（08—12）卖 533.333 MWh，其余为 0 */
const published = (resourceId: string, blockNo: number) =>
  resourceId === '煤A' && blockNo === 2 ? 533_333_333 : 0;

function makeMarket(opts: { cooldownSec?: number; published?: typeof published } = {}) {
  return new RollingMarket({
    sessionId: 'S1',
    resources,
    publishedPosition: opts.published ?? published,
    flipCooldownSec: opts.cooldownSec ?? 180,
  });
}

const BLOCK = 2; // 08:00—12:00
let clock = 1_000_000;
const tick = (ms = 1000) => (clock += ms);

describe('G2 在簿价成交（指南三（二）3 例）', () => {
  it('簿上有 350 卖单，买方以 360 申报 → 成交价 350', () => {
    const m = makeMarket();
    m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 3_500, qty: 100, nowMs: tick() });
    const r = m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 3_600, qty: 100, nowMs: tick() });
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]).toMatchObject({ qty: 100, priceC: 35_000, takerSide: 'BUY' });
    expect(fmtPrice(r.trades[0]!.priceC)).toBe('350.00');
    expect(m.restingOrders()).toHaveLength(0);
  });

  it('反向同理：簿上有 360 买单，卖方以 350 申报 → 成交价 360', () => {
    const m = makeMarket();
    m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 3_600, qty: 50, nowMs: tick() });
    const r = m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 3_500, qty: 50, nowMs: tick() });
    expect(r.trades[0]!.priceC).toBe(36_000);
  });
});

describe('G1 跨档撮合（问答 §3 图5 原例）', () => {
  it('卖 450×12 / 460×18 / 470×25，买 460×25 → 12@450 + 13@460，均价 455.2', () => {
    const m = makeMarket();
    m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 4_500, qty: 12, nowMs: tick() });
    m.submit({ resourceId: '煤B', blockNo: BLOCK, priceX10: 4_600, qty: 18, nowMs: tick() });
    m.submit({ resourceId: '煤C', blockNo: BLOCK, priceX10: 4_700, qty: 25, nowMs: tick() });

    const r = m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 4_600, qty: 25, nowMs: tick() });
    expect(r.trades.map((t) => [t.priceC, t.qty])).toEqual([
      [45_000, 12],
      [46_000, 13],
    ]);
    const cost = r.trades.reduce((s, t) => s + t.priceC * t.qty, 0);
    expect(cost / 25).toBe(45_520); // 455.20 元/MWh
  });

  it('460 元档剩余 5 MWh 留在簿上（价格、位置不变）', () => {
    const m = makeMarket();
    m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 4_500, qty: 12, nowMs: tick() });
    m.submit({ resourceId: '煤B', blockNo: BLOCK, priceX10: 4_600, qty: 18, nowMs: tick() });
    m.submit({ resourceId: '煤C', blockNo: BLOCK, priceX10: 4_700, qty: 25, nowMs: tick() });
    m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 4_600, qty: 25, nowMs: tick() });

    const d = m.depth(BLOCK);
    expect(d.asks).toEqual([
      { priceX10: 4_600, qty: 5, orderCount: 1 },
      { priceX10: 4_700, qty: 25, orderCount: 1 },
    ]);
    expect(d.bestAskX10).toBe(4_600);
  });
});

describe('价格优先 / 时间优先', () => {
  it('同价先挂先成交', () => {
    const m = makeMarket();
    const first = m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 4_000, qty: 10, nowMs: tick() });
    const second = m.submit({ resourceId: '煤B', blockNo: BLOCK, priceX10: 4_000, qty: 10, nowMs: tick() });
    expect(first.order.seq).toBeLessThan(second.order.seq);

    const r = m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 4_000, qty: 10, nowMs: tick() });
    expect(r.trades[0]!.sellOrderId).toBe(first.order.id);
    expect(r.trades[0]!.buyResourceId).toBe('荷X');
    expect(m.depth(BLOCK).asks).toEqual([{ priceX10: 4_000, qty: 10, orderCount: 1 }]);
  });

  it('价格优先胜过时间优先：后挂的低价先成交', () => {
    const m = makeMarket();
    m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 4_200, qty: 10, nowMs: tick() });
    m.submit({ resourceId: '煤B', blockNo: BLOCK, priceX10: 4_000, qty: 10, nowMs: tick() });
    const r = m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 4_100, qty: 10, nowMs: tick() });
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]!.priceC).toBe(40_000);
  });

  it('不交叉的单挂入簿，不成交', () => {
    const m = makeMarket();
    const r = m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 5_000, qty: 10, nowMs: tick() });
    expect(r.trades).toHaveLength(0);
    expect(r.order.status).toBe('OPEN');
    expect(m.depth(BLOCK).bestAskX10).toBe(5_000);
  });

  it('主动单剩余量按自身价入簿（成为被动方）', () => {
    const m = makeMarket();
    m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 4_500, qty: 12, nowMs: tick() });
    const r = m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 4_600, qty: 25, nowMs: tick() });
    expect(r.trades[0]!.qty).toBe(12);
    expect(r.order.status).toBe('PARTIAL');
    expect(m.depth(BLOCK).bids).toEqual([{ priceX10: 4_600, qty: 13, orderCount: 1 }]);

    // 后到的卖单打到这张挂着的买单 → 成交价仍是 460（买单是 maker）
    const r2 = m.submit({ resourceId: '煤B', blockNo: BLOCK, priceX10: 4_400, qty: 13, nowMs: tick() });
    expect(r2.trades[0]!.priceC).toBe(46_000);
  });
});

describe('标的隔离', () => {
  it('不同四小时范围互不撮合', () => {
    const m = makeMarket();
    m.submit({ resourceId: '煤A', blockNo: 0, priceX10: 4_000, qty: 10, nowMs: tick() });
    const r = m.submit({ resourceId: '荷X', blockNo: 1, priceX10: 5_000, qty: 10, nowMs: tick() });
    expect(r.trades).toHaveLength(0);
    expect(m.depth(0).bestAskX10).toBe(4_000);
    expect(m.depth(1).bestBidX10).toBe(5_000);
  });
});

describe('G4 额度引擎（贯穿撮合）', () => {
  const quotaOf = (resourceId: string, blockNo: number) => 100;
  function smallMarket() {
    return new RollingMarket({
      sessionId: 'Q',
      resources,
      publishedPosition: (r, b) =>
        b !== BLOCK ? 0 : r === '煤A' ? mwh(60) : r === '荷X' ? mwh(40) : 0,
      flipCooldownSec: 180,
      blockQuotaMwh: { COAL: quotaOf('', 0), GAS: 100, LOAD: 100 },
    });
  }

  it('下单占用额度、成交转为已成交、撤单释放', () => {
    const m = smallMarket();
    // 剩余可售 = 100 − 60 = 40
    expect(m.quota('煤A', BLOCK).maxForwardOrderMwh).toBe(40);

    const a = m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 5_000, qty: 15, nowMs: tick() });
    let q = m.quota('煤A', BLOCK);
    expect(q.restingForward).toBe(15);
    expect(q.maxForwardOrderMwh).toBe(25);

    // 荷X 方向为买入，但与 5,000 不交叉 → 手动用低价卖单不行（煤炭已是卖方）
    m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 5_000, qty: 10, nowMs: tick() });
    q = m.quota('煤A', BLOCK);
    expect(q.filledForward).toBe(10);
    expect(q.restingForward).toBe(5);
    expect(q.maxForwardOrderMwh).toBe(25); // 100 − (60+10) − 5

    m.cancel(a.order.id);
    q = m.quota('煤A', BLOCK);
    expect(q.restingForward).toBe(0);
    expect(q.maxForwardOrderMwh).toBe(30); // 100 − 70
  });

  it('超额度下单直接拒绝，并告知最多可报', () => {
    const m = smallMarket();
    try {
      m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 5_000, qty: 41, nowMs: tick() });
      expect.unreachable();
    } catch (e: any) {
      expect(e.code).toBe('QUOTA_EXCEEDED');
      expect(e.violations[0].maxAllowed).toBe(40);
    }
  });

  it('Q0 = 0 的资源没有可买回额度', () => {
    const m = smallMarket();
    expect(m.quota('煤B', BLOCK).maxReverseOrderMwh).toBe(0);
    m.flipDirection('T_B', BLOCK, tick());
    try {
      m.submit({ resourceId: '煤B', blockNo: BLOCK, priceX10: 4_000, qty: 2, nowMs: tick() });
      expect.unreachable();
    } catch (e: any) {
      expect(e.code).toBe('QUOTA_EXCEEDED');
      expect(e.violations[0].maxAllowed).toBe(0);
    }
  });

  it('换向后买回 20，净仓位 60−20=40，正向额度回升', () => {
    const m = smallMarket();
    m.flipDirection('T_A', BLOCK, tick());
    m.flipDirection('T_X', BLOCK, tick()); // 售电商转卖
    expect(m.quota('煤A', BLOCK).maxReverseOrderMwh).toBe(60);
    m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 4_000, qty: 20, nowMs: tick() });
    const r = m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 3_900, qty: 20, nowMs: tick() });
    expect(r.trades[0]!.priceC).toBe(40_000); // 在簿价：煤A 挂的 4000
    expect(m.filledMwh('煤A', BLOCK)).toEqual({ forward: 0, reverse: 20 });
    expect(m.netPositionMwh('煤A', BLOCK)).toBe(40);
    expect(m.quota('煤A', BLOCK).maxForwardOrderMwh).toBe(60); // 100 − 40
  });
});

describe('换向：队级、撤挂单、保留成交、冷却', () => {
  function busyMarket() {
    const m = new RollingMarket({
      sessionId: 'F',
      resources,
      publishedPosition: (r, b) => (r === '煤A' && b === BLOCK ? 533_333_333 : 0),
      flipCooldownSec: 180,
    });
    // 煤A 卖 15，成交 10、余 5（指南原文例）
    m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 3_400, qty: 15, nowMs: tick() });
    m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 3_500, qty: 10, nowMs: tick() });
    return m;
  }

  it('换向撤销剩余挂单，已成交保留', () => {
    const m = busyMarket();
    expect(m.quota('煤A', BLOCK).restingForward).toBe(5);

    const ev = m.flipDirection('T_A', BLOCK, tick());
    const cancel = ev.find((e) => e.type === 'ORDER_CANCELLED');
    expect(cancel).toMatchObject({ releasedQty: 5, reason: 'FLIP' });

    const q = m.quota('煤A', BLOCK);
    expect(q.filledForward).toBe(10);
    expect(q.restingForward).toBe(0);
    expect(q.netU).toBe(533_333_333 + 10 * MWH);
  });

  it('煤机和燃机一同换向，方向和额度各自独立计算', () => {
    const m = busyMarket();
    m.flipDirection('T_A', BLOCK, tick());
    expect(m.sideOf('煤A', BLOCK)).toBe('BUY');
    expect(m.sideOf('燃A', BLOCK)).toBe('BUY');
    expect(m.sideOf('燃A', 0)).toBe('SELL'); // 其他标的不受影响
    expect(m.quota('燃A', BLOCK).maxReverseOrderMwh).toBe(0); // 燃A 无前序净仓位
  });

  it('冷却 180 秒内不得再次换向', () => {
    const m = busyMarket();
    const t0 = tick();
    m.flipDirection('T_A', BLOCK, t0);
    expect(() => m.flipDirection('T_A', BLOCK, t0 + 60_000)).toThrow(/换向冷却中，剩余 120 秒/);
    expect(() => m.flipDirection('T_A', BLOCK, t0 + 179_999)).toThrow(/换向冷却中，剩余 1 秒/);
    expect(() => m.flipDirection('T_A', BLOCK, t0 + 180_000)).not.toThrow();
  });

  it('冷却按标的独立计时', () => {
    const m = busyMarket();
    const t0 = tick();
    m.flipDirection('T_A', BLOCK, t0);
    expect(() => m.flipDirection('T_A', 3, t0 + 1000)).not.toThrow();
  });

  it('对外暴露冷却剩余秒数与截止时间，供页面倒计时', () => {
    const m = busyMarket();
    const t0 = tick();
    expect(m.flipCooldownSec).toBe(180);
    expect(m.flipCooldownRemainingSec('T_A', BLOCK, t0)).toBe(0);
    expect(m.flipCooldownUntilMs('T_A', BLOCK)).toBe(0);

    m.flipDirection('T_A', BLOCK, t0);
    expect(m.flipCooldownUntilMs('T_A', BLOCK)).toBe(t0 + 180_000);
    expect(m.flipCooldownRemainingSec('T_A', BLOCK, t0)).toBe(180);
    expect(m.flipCooldownRemainingSec('T_A', BLOCK, t0 + 60_000)).toBe(120);
    expect(m.flipCooldownRemainingSec('T_A', BLOCK, t0 + 179_999)).toBe(1);
    expect(m.flipCooldownRemainingSec('T_A', BLOCK, t0 + 180_000)).toBe(0);
    // 其他标的没有冷却
    expect(m.flipCooldownRemainingSec('T_A', 3, t0)).toBe(0);
  });

  it('冷却为 0 时可连续切换（教学场景）', () => {
    const m = makeMarket({ cooldownSec: 0, published });
    const t0 = tick();
    m.flipDirection('T_A', BLOCK, t0);
    expect(() => m.flipDirection('T_A', BLOCK, t0)).not.toThrow();
    expect(m.directionOf('T_A', BLOCK)).toBe('FORWARD');
  });

  it('快照往返后盘口、额度、成交、方向与冷却一致，且可继续交易', () => {
    const m = busyMarket();
    const t0 = tick();
    // 再挂两笔：一笔与卖盘成交、一笔留在簿上
    m.submit({ resourceId: '荷X', blockNo: BLOCK, priceX10: 3_600, qty: 20, nowMs: t0 });
    m.submit({ resourceId: '煤B', blockNo: BLOCK, priceX10: 3_650, qty: 30, nowMs: t0 + 1 });
    m.flipDirection('T_A', BLOCK, t0 + 2);

    const snap = m.toSnapshot();
    const r = RollingMarket.fromSnapshot(snap);

    expect(r.depth(BLOCK)).toEqual(m.depth(BLOCK));
    expect(r.trades()).toEqual(m.trades());
    expect(r.restingOrders().map((o) => o.id)).toEqual(m.restingOrders().map((o) => o.id));
    expect(r.directionOf('T_A', BLOCK)).toBe('REVERSE');
    expect(r.directionOf('T_B', BLOCK)).toBe('FORWARD');
    expect(r.flipCooldownRemainingSec('T_A', BLOCK, t0 + 2)).toBe(180);
    expect(r.flipCooldownRemainingSec('T_A', BLOCK, t0 + 60_002)).toBe(120);
    for (const [resourceId, blockNo] of [
      ['煤A', BLOCK],
      ['燃A', BLOCK],
      ['煤B', BLOCK],
      ['荷X', BLOCK],
      ['煤A', 0],
    ] as const) {
      expect(r.quota(resourceId, blockNo)).toEqual(m.quota(resourceId, blockNo));
    }

    // 恢复后继续下单仍能正常撮合
    const before = r.trades().length;
    const res = r.submit({ resourceId: '荷Y', blockNo: BLOCK, priceX10: 3_700, qty: 5, nowMs: t0 + 10 });
    expect(res.trades.length).toBeGreaterThan(0);
    expect(r.trades().length).toBeGreaterThan(before);
    expect(r.isCrossed(BLOCK)).toBe(false);
  });

  it('过期状态下单会被拦住（expectedSide）', () => {
    const m = busyMarket();
    const t0 = tick();
    m.flipDirection('T_A', BLOCK, t0);
    expect(() =>
      m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 4_000, qty: 2, nowMs: t0, expectedSide: 'SELL' }),
    ).toThrow(/SIDE_MISMATCH/);
  });
});

describe('收盘', () => {
  it('未成交挂单失效并释放额度，之后禁止下单', () => {
    const m = makeMarket();
    m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 6_000, qty: 10, nowMs: tick() });
    expect(m.quota('煤A', BLOCK).restingForward).toBe(10);

    const ev = m.close();
    expect(ev.filter((e) => e.type === 'ORDER_CANCELLED')).toHaveLength(1);
    expect(m.quota('煤A', BLOCK).restingForward).toBe(0);
    expect(m.restingOrders()).toHaveLength(0);
    expect(() => m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 6_000, qty: 2, nowMs: tick() })).toThrow(
      /本场已收盘/,
    );
  });
});

describe('申报校验', () => {
  it('单笔 < 2 MWh 或非整数 → QTY_MIN', () => {
    const m = makeMarket();
    expect(() => m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 4_000, qty: 1, nowMs: tick() })).toThrow(/QTY_MIN/);
  });

  it('价格越界 → PRICE_RANGE', () => {
    const m = makeMarket();
    expect(() => m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 999, nowMs: tick(), qty: 2 })).toThrow(
      /PRICE_RANGE/,
    );
    expect(() => m.submit({ resourceId: '煤A', blockNo: BLOCK, priceX10: 9_001, nowMs: tick(), qty: 2 })).toThrow(
      /PRICE_RANGE/,
    );
  });

  it('标的越界 → BLOCK_INVALID', () => {
    const m = makeMarket();
    expect(() => m.submit({ resourceId: '煤A', blockNo: 6, priceX10: 4_000, qty: 2, nowMs: tick() })).toThrow(
      /BLOCK_INVALID/,
    );
  });
});
