import type { Declaration, Side } from '../common/types.js';
import type { PriceX10 } from '../common/fixed.js';

export interface LevelSeg {
  resourceId: string;
  qty: number;
}

export interface Level {
  priceX10: PriceX10;
  /** 该价位申报总量 */
  qty: number;
  /** 含本档在内的累计量（按优先顺序） */
  cum: number;
  segs: LevelSeg[];
}

export interface Ladder {
  side: Side;
  /** 按优先顺序排列：卖价升序 / 买价降序 */
  levels: Level[];
  total: number;
}

/**
 * 把两侧申报聚合成价格阶梯。同价位的多段合并到一个 Level，
 * 用于「边际同价按申报电量比例分配」。
 *
 * 卖：(price 升序, resourceId 升序)
 * 买：(price 降序, resourceId 升序)
 * 同一资源内的段序由 validate 保证严格递增/递减，聚合后不影响正确性。
 */
export function buildLadder(decls: readonly Declaration[], side: Side): Ladder {
  const byPrice = new Map<PriceX10, LevelSeg[]>();
  for (const d of decls) {
    if (d.side !== side) continue;
    for (const s of d.segments) {
      if (s.qty <= 0) continue;
      const bucket = byPrice.get(s.priceX10);
      if (bucket) bucket.push({ resourceId: d.resourceId, qty: s.qty });
      else byPrice.set(s.priceX10, [{ resourceId: d.resourceId, qty: s.qty }]);
    }
  }
  const prices = [...byPrice.keys()].sort((a, b) => (side === 'SELL' ? a - b : b - a));
  const levels: Level[] = [];
  let cum = 0;
  for (const priceX10 of prices) {
    const segs = byPrice.get(priceX10)!;
    segs.sort((a, b) => (a.resourceId < b.resourceId ? -1 : a.resourceId > b.resourceId ? 1 : 0));
    const qty = segs.reduce((s, x) => s + x.qty, 0);
    cum += qty;
    levels.push({ priceX10, qty, cum, segs });
  }
  return { side, levels, total: cum };
}

/**
 * 阶梯上第 v 个 MWh 所在档的价格（v 从 1 开始）。
 * v > total 时返回最后一档价格（调用方保证 v ≤ total）。
 */
export function priceAt(ladder: Ladder, v: number): PriceX10 {
  const { levels } = ladder;
  if (levels.length === 0) throw new Error('empty ladder');
  let lo = 0;
  let hi = levels.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (levels[mid]!.cum >= v) hi = mid;
    else lo = mid + 1;
  }
  return levels[lo]!.priceX10;
}

export interface LevelAllocation {
  level: Level;
  matchedQty: number;
  mode: 'FULL' | 'PRO_RATA';
  byResource: Array<{ resourceId: string; qty: number }>;
}

/**
 * 按优先顺序从阶梯上成交 `volume`，返回逐档分配结果。
 *
 * 落在某一档中途且该档含多个申报段时，按申报电量比例分配
 * （指南：边际同价申报不能全部成交时，按各报价段的申报电量比例分配成交电量）。
 * 用「最大余数法」分配取整残差，余数相同按 resourceId 升序，保证确定性且总量守恒。
 */
export function allocateLadder(ladder: Ladder, volume: number): LevelAllocation[] {
  const out: LevelAllocation[] = [];
  let remaining = volume;
  for (const level of ladder.levels) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, level.qty);
    remaining -= take;
    if (take === level.qty) {
      out.push({
        level,
        matchedQty: take,
        mode: 'FULL',
        byResource: level.segs.map((s) => ({ resourceId: s.resourceId, qty: s.qty })),
      });
    } else {
      out.push({
        level,
        matchedQty: take,
        mode: 'PRO_RATA',
        byResource: proRata(level.segs, take),
      });
    }
  }
  return out;
}

/** 最大余数法：把 take 按 qty 比例分给各段，总和恰为 take。 */
export function proRata(segs: readonly LevelSeg[], take: number): Array<{ resourceId: string; qty: number }> {
  const totalQty = segs.reduce((s, x) => s + x.qty, 0);
  const base = segs.map((s) => Math.floor((take * s.qty) / totalQty));
  const remainders = segs.map((s, i) => ({
    i,
    resourceId: s.resourceId,
    r: take * s.qty - base[i]! * totalQty,
  }));
  let left = take - base.reduce((s, x) => s + x, 0);
  remainders.sort((a, b) => (b.r !== a.r ? b.r - a.r : a.resourceId < b.resourceId ? -1 : 1));
  for (const item of remainders) {
    if (left <= 0) break;
    base[item.i]! += 1;
    left -= 1;
  }
  return segs.map((s, i) => ({ resourceId: s.resourceId, qty: base[i]! }));
}
