import { clearPriceC } from '../common/fixed.js';
import { RuleError, type RuleViolation } from '../common/errors.js';
import type { ClearingResult, Declaration, Fill, MarginalInfo } from '../common/types.js';
import { allocateLadder, buildLadder, priceAt, type Ladder, type LevelAllocation } from './ladder.js';
import { validateBaseDeclaration } from './validate.js';

export interface BaseAuctionInput {
  declarations: readonly Declaration[];
  /** resourceId → 该资源本标的剩余额度（MWh）。缺省视为不限 */
  quotaRemainingMwh?: Record<string, number>;
  /** 是否校验额度（默认 true） */
  validateQuota?: boolean;
}

/**
 * 中长期基荷集中竞价出清 —— 边际统一出清价。
 *
 * 核心：成交量 V 是「购方边际价 ≥ 售方边际价」的最大可行量，判定单调 → 二分。
 *   V  = max{ v ∈ [0, min(totalB, totalS)] : pB(v) ≥ pS(v) }
 *   P* = (pB(V) + pS(V)) / 2
 *
 * 其中 pB(v)/pS(v) 是买方（降序）/ 卖方（升序）阶梯上第 v 个 MWh 所在档的价格。
 * 这样「购方与售方边际成交价格不一致时取算术平均值」与「边际同价按比例分配」
 * 都由同一个 V 自然导出，不需要边匹配边定价。
 */
export function clearBaseAuction(input: BaseAuctionInput): ClearingResult {
  const quota = input.quotaRemainingMwh ?? {};
  const validateQuota = input.validateQuota ?? true;

  const violations: RuleViolation[] = [];
  for (const d of input.declarations) {
    const remaining = quota[d.resourceId];
    violations.push(
      ...validateBaseDeclaration(d, validateQuota && remaining !== undefined ? remaining : Number.POSITIVE_INFINITY),
    );
  }
  if (violations.length > 0) throw new RuleError(violations);

  const sell = buildLadder(input.declarations, 'SELL');
  const buy = buildLadder(input.declarations, 'BUY');

  const vMax = Math.min(sell.total, buy.total);
  const volume = findCrossingVolume(sell, buy, vMax);

  if (volume === 0) {
    return {
      volume: 0,
      priceC: null,
      buyMarginalX10: null,
      sellMarginalX10: null,
      fills: [],
      marginal: { buy: null, sell: null },
      unmatched: { buy: buy.total, sell: sell.total },
    };
  }

  const buyMarginalX10 = priceAt(buy, volume);
  const sellMarginalX10 = priceAt(sell, volume);
  const priceC = clearPriceC(buyMarginalX10, sellMarginalX10);

  const sellAlloc = allocateLadder(sell, volume);
  const buyAlloc = allocateLadder(buy, volume);

  return {
    volume,
    priceC,
    buyMarginalX10,
    sellMarginalX10,
    fills: aggregate(sellAlloc, buyAlloc, priceC),
    marginal: {
      buy: toMarginalInfo(buyAlloc),
      sell: toMarginalInfo(sellAlloc),
    },
    unmatched: { buy: buy.total - volume, sell: sell.total - volume },
  };
}

/** V = max{ v : pB(v) ≥ pS(v) }；单调判定 → 二分（含 vMax 快速通道）。 */
export function findCrossingVolume(sell: Ladder, buy: Ladder, vMax: number): number {
  if (vMax <= 0) return 0;
  if (priceAt(buy, vMax) >= priceAt(sell, vMax)) return vMax;
  let lo = 0; // 可行（v = 0 视为可行下界）
  let hi = vMax; // 不可行
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (priceAt(buy, mid) >= priceAt(sell, mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

function toMarginalInfo(alloc: LevelAllocation[]): MarginalInfo | null {
  const last = alloc.at(-1);
  if (!last) return null;
  return {
    priceX10: last.level.priceX10,
    declaredQty: last.level.qty,
    matchedQty: last.matchedQty,
    mode: last.mode,
    ...(last.mode === 'PRO_RATA' ? { allocation: last.byResource } : {}),
  };
}

function aggregate(sellAlloc: LevelAllocation[], buyAlloc: LevelAllocation[], priceC: number): Fill[] {
  const map = new Map<string, number>();
  for (const alloc of [...sellAlloc, ...buyAlloc]) {
    for (const { resourceId, qty } of alloc.byResource) {
      map.set(resourceId, (map.get(resourceId) ?? 0) + qty);
    }
  }
  return [...map.entries()]
    .filter(([, qty]) => qty > 0)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([resourceId, qty]) => ({ resourceId, qty, priceC }));
}
