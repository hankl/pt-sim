import { describe, expect, it } from 'vitest';
import {
  clearBaseAuction,
  baseContractCurve,
  fmtPrice,
  fmtYuan,
  moneyCents,
  mwh,
  toMwh,
  type Declaration,
} from '../src/index.js';

const decl = (resourceId: string, side: 'BUY' | 'SELL', segs: Array<[number, number]>): Declaration => ({
  resourceId,
  side,
  segments: segs.map(([qty, priceX10]) => ({ qty, priceX10 })),
});

describe('G3 集中竞价量价匹配（问答 §3 图4 原例）', () => {
  // 买：430 元 × 12,000 优先成交；400 元档剩余需求仅 6,000
  // 卖：380 元 × 12,000；400 元档申报 8,000 但只能成交 6,000
  const declarations: Declaration[] = [
    decl('S_A', 'SELL', [[12_000, 3_800]]),
    decl('S_B', 'SELL', [[8_000, 4_000]]),
    decl('B_A', 'BUY', [[12_000, 4_300]]),
    decl('B_B', 'BUY', [[6_000, 4_000]]),
  ];

  it('成交 18,000 MWh，统一价 400.00 元/MWh', () => {
    const r = clearBaseAuction({ declarations });
    expect(r.volume).toBe(18_000);
    expect(r.priceC).toBe(40_000);
    expect(fmtPrice(r.priceC!)).toBe('400.00');
    expect(r.buyMarginalX10).toBe(4_000);
    expect(r.sellMarginalX10).toBe(4_000);
  });

  it('卖方 400 元档 8,000 只成交 6,000（边际同价按比例分配）', () => {
    const r = clearBaseAuction({ declarations });
    expect(r.marginal.sell).toMatchObject({ priceX10: 4_000, declaredQty: 8_000, matchedQty: 6_000, mode: 'PRO_RATA' });
    expect(r.fills).toEqual(
      expect.arrayContaining([
        { resourceId: 'S_A', qty: 12_000, priceC: 40_000 },
        { resourceId: 'S_B', qty: 6_000, priceC: 40_000 },
        { resourceId: 'B_A', qty: 12_000, priceC: 40_000 },
        { resourceId: 'B_B', qty: 6_000, priceC: 40_000 },
      ]),
    );
    // 双侧成交量守恒
    const sellQty = r.fills.filter((f) => f.resourceId.startsWith('S_')).reduce((s, f) => s + f.qty, 0);
    const buyQty = r.fills.filter((f) => f.resourceId.startsWith('B_')).reduce((s, f) => s + f.qty, 0);
    expect(sellQty).toBe(r.volume);
    expect(buyQty).toBe(r.volume);
  });
});

describe('边际统一出清价 = 双方边际价算术平均', () => {
  it('购方 405 / 售方 395 → 400.00', () => {
    const r = clearBaseAuction({
      declarations: [decl('S', 'SELL', [[100, 3_950]]), decl('B', 'BUY', [[120, 4_050]])],
    });
    expect(r.volume).toBe(100);
    expect(r.sellMarginalX10).toBe(3_950);
    expect(r.buyMarginalX10).toBe(4_050);
    expect(r.priceC).toBe(40_000);
  });

  it('边际价差落在 0.05 元时仍为精确值（无浮点误差）', () => {
    // 395.1 与 395.2 → 395.15
    const r = clearBaseAuction({
      declarations: [decl('S', 'SELL', [[100, 3_951]]), decl('B', 'BUY', [[120, 3_952]])],
    });
    expect(r.priceC).toBe(39_515);
    expect(fmtPrice(r.priceC!)).toBe('395.15');
  });
});

describe('边际同价按申报电量比例分配', () => {
  it('同价两段按比例拆（3,000 / 7,000，共成交 5,000）', () => {
    const r = clearBaseAuction({
      declarations: [
        decl('S_A', 'SELL', [[3_000, 3_000]]),
        decl('S_B', 'SELL', [[7_000, 3_000]]),
        decl('B_A', 'BUY', [[5_000, 4_000]]),
      ],
    });
    expect(r.volume).toBe(5_000);
    expect(r.fills.find((f) => f.resourceId === 'S_A')!.qty).toBe(1_500);
    expect(r.fills.find((f) => f.resourceId === 'S_B')!.qty).toBe(3_500);
  });

  it('除不尽时用最大余数法，余数相同按 resourceId 升序，总和守恒', () => {
    // 三个卖家同价各 2 MWh（共 6），买方只要 4 → 各得 4×2/6 = 1.333
    const r = clearBaseAuction({
      declarations: [
        decl('S_A', 'SELL', [[2, 3_000]]),
        decl('S_B', 'SELL', [[2, 3_000]]),
        decl('S_C', 'SELL', [[2, 3_000]]),
        decl('B_A', 'BUY', [[4, 4_000]]),
      ],
    });
    expect(r.volume).toBe(4);
    const get = (id: string) => r.fills.find((f) => f.resourceId === id)?.qty ?? 0;
    expect([get('S_A'), get('S_B'), get('S_C')]).toEqual([2, 1, 1]);
    expect(get('S_A') + get('S_B') + get('S_C')).toBe(4);
  });

  it('买单侧同价同样按比例分配', () => {
    // 供给只 2,000，两个买家同价共 8,000 → 按 2:6 分
    const r = clearBaseAuction({
      declarations: [
        decl('S_A', 'SELL', [[2_000, 3_000]]),
        decl('B_A', 'BUY', [[2_000, 4_000]]),
        decl('B_B', 'BUY', [[6_000, 4_000]]),
      ],
    });
    expect(r.volume).toBe(2_000);
    const get = (id: string) => r.fills.find((f) => f.resourceId === id)?.qty ?? 0;
    expect([get('B_A'), get('B_B')]).toEqual([500, 1_500]);
    expect(r.marginal.buy).toMatchObject({ declaredQty: 8_000, matchedQty: 2_000, mode: 'PRO_RATA' });
  });
});

describe('无成交与单侧申报', () => {
  it('买卖价不交叉 → 无成交、无出清价', () => {
    const r = clearBaseAuction({
      declarations: [decl('S', 'SELL', [[100, 5_000]]), decl('B', 'BUY', [[100, 4_000]])],
    });
    expect(r.volume).toBe(0);
    expect(r.priceC).toBeNull();
    expect(r.fills).toEqual([]);
    expect(r.unmatched).toEqual({ buy: 100, sell: 100 });
  });

  it('只有一侧申报 → 无成交', () => {
    const r = clearBaseAuction({ declarations: [decl('B', 'BUY', [[100, 4_000]])] });
    expect(r.volume).toBe(0);
    expect(r.priceC).toBeNull();
  });

  it('供不应求时全部卖出成交，边际价取被填满的最后一档', () => {
    const r = clearBaseAuction({
      declarations: [
        decl('S_A', 'SELL', [[100, 3_000]]),
        decl('S_B', 'SELL', [[100, 3_100]]),
        decl('B_A', 'BUY', [[900, 4_000]]),
      ],
    });
    expect(r.volume).toBe(200);
    expect(r.sellMarginalX10).toBe(3_100);
    expect(r.buyMarginalX10).toBe(4_000);
    expect(r.priceC).toBe(35_500); // (3100+4000)/2 = 355.00
  });
});

describe('合规校验', () => {
  it('卖方价格未严格递增 → SEG_ORDER', () => {
    expect(() =>
      clearBaseAuction({
        declarations: [decl('S', 'SELL', [[100, 3_000], [100, 3_000]]), decl('B', 'BUY', [[200, 4_000]])],
      }),
    ).toThrow(/SEG_ORDER/);
  });

  it('买方价格未严格递减 → SEG_ORDER', () => {
    expect(() =>
      clearBaseAuction({
        declarations: [decl('S', 'SELL', [[200, 3_000]]), decl('B', 'BUY', [[100, 4_000], [100, 4_100]])],
      }),
    ).toThrow(/SEG_ORDER/);
  });

  it('超出剩余额度 → QUOTA_EXCEEDED 并给出上限', () => {
    try {
      clearBaseAuction({
        declarations: [decl('S', 'SELL', [[14_401, 3_000]]), decl('B', 'BUY', [[14_401, 4_000]])],
        quotaRemainingMwh: { S: 14_400, B: 17_280 },
      });
      expect.unreachable();
    } catch (e: any) {
      expect(e.code).toBe('QUOTA_EXCEEDED');
      expect(e.violations[0].maxAllowed).toBe(14_400);
    }
  });

  it('段数 > 5 → SEG_COUNT', () => {
    const segs: Array<[number, number]> = [[10, 2_000], [10, 2_100], [10, 2_200], [10, 2_300], [10, 2_400], [10, 2_500]];
    expect(() =>
      clearBaseAuction({ declarations: [decl('S', 'SELL', segs), decl('B', 'BUY', [[100, 8_000]])] }),
    ).toThrow(/SEG_COUNT/);
  });

  it('合计电量 < 2 MWh → TOTAL_QTY_MIN；价格越界 → SEG_PRICE_RANGE', () => {
    expect(() =>
      clearBaseAuction({ declarations: [decl('S', 'SELL', [[1, 3_000]]), decl('B', 'BUY', [[100, 4_000]])] }),
    ).toThrow(/TOTAL_QTY_MIN/);
    expect(() =>
      clearBaseAuction({ declarations: [decl('S', 'SELL', [[10, 1_900]]), decl('B', 'BUY', [[100, 4_000]])] }),
    ).toThrow(/SEG_PRICE_RANGE/);
  });

  it('空段留空不参与校验', () => {
    const r = clearBaseAuction({
      declarations: [
        { resourceId: 'S', side: 'SELL', segments: [{ qty: 100, priceX10: 3_000 }, { qty: 0, priceX10: 0 }] },
        decl('B', 'BUY', [[100, 4_000]]),
      ],
    });
    expect(r.volume).toBe(100);
  });
});

describe('G5 基荷合约曲线（操作指南 2.3）', () => {
  it('成交 12,000 MWh → 每小时 500、每 15min 125', () => {
    const curve = baseContractCurve(mwh(12_000));
    expect(curve).toHaveLength(96);
    expect(new Set(curve.map(toMwh))).toEqual(new Set([125]));
    // 每小时 = 4 × 125
    expect(toMwh(curve.slice(0, 4).reduce((a, b) => a + b, 0))).toBe(500);
  });

  it('成交 15,000 MWh 与 8,000 MWh 的均分（含 333.333/156.25 这类不整除值）', () => {
    expect(toMwh(baseContractCurve(mwh(15_000))[0]!)).toBe(156.25);
    const c = baseContractCurve(mwh(8_000));
    expect(toMwh(c[0]!)).toBeCloseTo(83.3333, 4);
    expect(toMwh(c.reduce((a, b) => a + b, 0))).toBe(8_000);
  });

  it('不整除时曲线守恒（整数除法残差由末段吸收）', () => {
    for (const q of [1, 7, 13, 101, 9_999, 14_400]) {
      const c = baseContractCurve(mwh(q));
      expect(toMwh(c.reduce((a, b) => a + b, 0))).toBe(q);
    }
  });
});

describe('金额定点运算', () => {
  it('100 MWh × 400.00 元/MWh = 40,000.00 元', () => {
    expect(fmtYuan(moneyCents(mwh(100), 40_000))).toBe('40000.00');
  });

  it('不整除电量也能精确到分', () => {
    // 83.3333 MWh（取 4 位）× 333.00
    const q = Math.round(83.3333 * 1_000_000);
    expect(fmtYuan(moneyCents(q, 33_300))).toBe('27749.99');
  });
});
