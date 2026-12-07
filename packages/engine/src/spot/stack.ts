import type { PriceX10 } from '../common/fixed.js';
import { DAY_AHEAD, UNIT_TECH } from '../config/params.js';
import type { RuleViolation } from '../common/errors.js';
import type { GenBid } from './types.js';

/**
 * 日前发电报价校验（指南表 9 + 公告三（二））：
 *  - 1~5 段；首段从 0 开始；
 *  - 首段结束出力 ≥ 最小技术出力；
 *  - 末段结束出力 = 有效最大出力；
 *  - 各段首尾连续、出力整数 MW；
 *  - 价格 200~800 元/MWh、步长 0.1、非递减。
 */
export function validateGenBid(bid: GenBid): RuleViolation[] {
  const v: RuleViolation[] = [];
  const tech = UNIT_TECH[bid.kind];
  const segs = bid.segments;
  const rid = bid.unitId;

  if (segs.length < 1 || segs.length > DAY_AHEAD.maxSegments) {
    v.push({ code: 'SEG_COUNT', message: `报价段数须为 1~${DAY_AHEAD.maxSegments}`, resourceId: rid });
    return v;
  }
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (!Number.isInteger(s.endMw)) {
      v.push({ code: 'SEG_QTY_STEP', message: `第 ${i + 1} 段结束出力须为整数 MW`, resourceId: rid, segIndex: i });
    }
    if (i > 0 && s.endMw <= segs[i - 1]!.endMw) {
      v.push({ code: 'SEG_ORDER', message: `第 ${i + 1} 段出力未递增`, resourceId: rid, segIndex: i });
    }
    if (!Number.isInteger(s.priceX10) || s.priceX10 < DAY_AHEAD.priceMinX10 || s.priceX10 > DAY_AHEAD.priceMaxX10) {
      v.push({
        code: 'SEG_PRICE_RANGE',
        message: `第 ${i + 1} 段价格须在 ${DAY_AHEAD.priceMinX10 / 10}~${DAY_AHEAD.priceMaxX10 / 10} 元/MWh 且步长 0.1`,
        resourceId: rid,
        segIndex: i,
      });
    }
    if (i > 0 && s.priceX10 < segs[i - 1]!.priceX10) {
      v.push({ code: 'SEG_ORDER', message: `第 ${i + 1} 段报价低于前一段（须非递减）`, resourceId: rid, segIndex: i });
    }
  }
  if (segs[0]!.endMw < tech.minMw) {
    v.push({
      code: 'SEG_QTY_MIN',
      message: `首段结束出力不得低于最小技术出力 ${tech.minMw} MW`,
      resourceId: rid,
      segIndex: 0,
    });
  }
  if (segs.at(-1)!.endMw !== tech.maxMw) {
    v.push({
      code: 'SEG_QTY_MIN',
      message: `末段结束出力须等于有效最大出力 ${tech.maxMw} MW，当前 ${segs.at(-1)!.endMw}`,
      resourceId: rid,
      segIndex: segs.length - 1,
    });
  }
  return v;
}

export interface Block {
  unitId: string;
  /** 可选段电量（MW，最小技术出力以上） */
  mw: number;
  priceX10: PriceX10;
  segIndex: number;
}

export interface StackUnit {
  unitId: string;
  minMw: number;
  maxMw: number;
  /** 该机组最小出力部分的成本（元） */
  minCostYuan: number;
  blocks: Block[];
}

export interface NodeStack {
  node: number;
  units: StackUnit[];
  minMw: number;
  maxMw: number;
  /** 全局按价格升序的可选段 */
  blocks: Block[];
  /** 全部机组带最小出力时的可变成本（元） */
  minCostYuan: number;
  /** 无已开机组时的兜底边际价 */
  fallbackPriceX10: PriceX10;
}

/** 机组报价在出力 x 处的可变成本（元），按段积分 */
export function bidCostYuan(segs: ReadonlyArray<{ endMw: number; priceX10: PriceX10 }>, x: number): number {
  let cost = 0;
  let from = 0;
  for (const s of segs) {
    if (x <= from) break;
    const take = Math.min(x, s.endMw) - from;
    if (take > 0) cost += take * (s.priceX10 / 10);
    from = s.endMw;
  }
  return cost;
}

/**
 * 把一个节点上全部已开机组的报价堆成一条供给阶梯。
 *
 * 已开机组必须先带满最小技术出力（mandatory block），最小出力以上才是可选段。
 * 段价非递减 ⇒ 全局按价格排序后，单台机组的可选段仍是从小到大填，
 * 因此「机组出力 = min + 已填段之和」与前缀一致。
 */
export function buildNodeStack(
  bids: readonly GenBid[],
  committed: ReadonlySet<string>,
  node: number,
  fallbackPriceX10: PriceX10,
): NodeStack {
  const units: StackUnit[] = [];
  const blocks: Block[] = [];
  let minMw = 0;
  let maxMw = 0;
  let minCostYuan = 0;

  for (const bid of bids) {
    if (bid.node !== node || !committed.has(bid.unitId)) continue;
    const tech = UNIT_TECH[bid.kind];
    const unitBlocks: Block[] = [];
    let from = 0;
    bid.segments.forEach((s, i) => {
      const lo = Math.max(from, tech.minMw);
      if (s.endMw > lo) unitBlocks.push({ unitId: bid.unitId, mw: s.endMw - lo, priceX10: s.priceX10, segIndex: i });
      from = s.endMw;
    });
    units.push({
      unitId: bid.unitId,
      minMw: tech.minMw,
      maxMw: tech.maxMw,
      minCostYuan: bidCostYuan(bid.segments, tech.minMw),
      blocks: unitBlocks,
    });
    blocks.push(...unitBlocks);
    minMw += tech.minMw;
    maxMw += tech.maxMw;
    minCostYuan += bidCostYuan(bid.segments, tech.minMw);
  }

  blocks.sort((a, b) =>
    a.priceX10 !== b.priceX10 ? a.priceX10 - b.priceX10 : a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : a.segIndex - b.segIndex,
  );
  return { node, units, minMw, maxMw, blocks, minCostYuan, fallbackPriceX10 };
}

/** 阶梯在出力 x（MW）处的边际价 */
export function marginalPriceX10(stack: NodeStack, x: number): PriceX10 {
  const extra = x - stack.minMw;
  if (extra <= 0) return stack.blocks[0]?.priceX10 ?? stack.fallbackPriceX10;
  let acc = 0;
  for (const b of stack.blocks) {
    acc += b.mw;
    if (extra <= acc + 1e-9) return b.priceX10;
  }
  return stack.blocks.at(-1)?.priceX10 ?? stack.fallbackPriceX10;
}

/** 阶梯在出力 x 处的总可变成本（元） */
export function stackCostYuan(stack: NodeStack, x: number): number {
  let extra = x - stack.minMw;
  let cost = stack.minCostYuan;
  for (const b of stack.blocks) {
    if (extra <= 0) break;
    const take = Math.min(extra, b.mw);
    cost += take * (b.priceX10 / 10);
    extra -= take;
  }
  return cost;
}

/**
 * 在总出力 x 下逐机组出力（min + 按价格顺序填可选段）。
 *
 * 边际价位的余量**按容量比例摊给同价的所有机组**，而不是全部压给某台机：
 * 这样逐时段出力变化平滑，不会出现「同价机组之间来回跳 200 MW」的伪爬坡违约。
 */
export function dispatchStack(stack: NodeStack, x: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const u of stack.units) out.set(u.unitId, u.minMw);
  let extra = Math.max(0, Math.min(x, stack.maxMw) - stack.minMw);
  let i = 0;
  while (i < stack.blocks.length && extra > 1e-9) {
    const price = stack.blocks[i]!.priceX10;
    let j = i;
    let groupCap = 0;
    while (j < stack.blocks.length && stack.blocks[j]!.priceX10 === price) {
      groupCap += stack.blocks[j]!.mw;
      j += 1;
    }
    if (extra >= groupCap - 1e-9) {
      for (let k = i; k < j; k++) {
        const b = stack.blocks[k]!;
        out.set(b.unitId, (out.get(b.unitId) ?? 0) + b.mw);
      }
      extra -= groupCap;
    } else {
      const share = extra / groupCap;
      for (let k = i; k < j; k++) {
        const b = stack.blocks[k]!;
        out.set(b.unitId, (out.get(b.unitId) ?? 0) + b.mw * share);
      }
      extra = 0;
    }
    i = j;
  }
  return out;
}
