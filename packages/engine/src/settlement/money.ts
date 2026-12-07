import { divRoundHalfAwayFromZero, type PriceC, type QtyU } from '../common/fixed.js';

/**
 * 按权重分摊一笔金额，**总和精确守恒**（残差 1 分钱级别归入权重最大的那一个）。
 * 权重可为负（如煤机净合同电量可能为负），此时按精确比例分配后吸收残差。
 */
export function allocateProportional(
  totalCents: bigint,
  weights: ReadonlyArray<{ id: string; w: bigint }>,
): Map<string, bigint> {
  const out = new Map<string, bigint>();
  if (weights.length === 0) return out;
  if (totalCents === 0n) {
    for (const x of weights) out.set(x.id, 0n);
    return out;
  }
  let W = weights.reduce((s, x) => s + x.w, 0n);
  const effective =
    W === 0n
      ? // 权重全为 0（如实时电量为 0）→ 退化为等分，保证金额守恒、不凭空消失
        weights.map((x) => ({ id: x.id, w: 1n }))
      : weights;
  W = effective.reduce((s, x) => s + x.w, 0n);
  let distributed = 0n;
  for (const x of effective) {
    const amount = divRoundHalfAwayFromZero(totalCents * x.w, W);
    out.set(x.id, amount);
    distributed += amount;
  }
  let residual = totalCents - distributed;
  if (residual !== 0n) {
    // 残差归入权重绝对值最大的资源（同值按 id 升序），保证确定性
    let target = effective[0]!;
    for (const x of effective) {
      const ax = x.w < 0n ? -x.w : x.w;
      const at = target.w < 0n ? -target.w : target.w;
      if (ax > at || (ax === at && x.id < target.id)) target = x;
    }
    out.set(target.id, out.get(target.id)! + residual);
    residual = 0n;
  }
  return out;
}

/**
 * 派生价格（现货比较价、基准价这类加权均价）用 1e-8 元/MWh 精度的「微百分」整数承载，
 * 避免 float 直接进入金额。真实成交价（申报/出清价）仍用 PriceC 整数。
 */
export const PRICE_MICRO_CENTS_PER_YUAN = 100 * 1_000_000; // 元/MWh → 微百分

export function yuanPerMwhToMicroCents(yuanPerMwh: number): number {
  return Math.round(yuanPerMwh * PRICE_MICRO_CENTS_PER_YUAN);
}

/**
 * 电量(QtyU) × 派生价格(微百分 / MWh) → 分
 *   qty = qtyU × 1e-6 MWh，price = microCents × 1e-6 分/MWh
 *   → 金额(分) = qtyU × microCents × 1e-12
 */
export function moneyFromMicroPrice(qtyU: QtyU, microCents: number): bigint {
  return divRoundHalfAwayFromZero(BigInt(Math.round(qtyU)) * BigInt(Math.round(microCents)), 1_000_000_000_000n);
}

/** 电量(QtyU) × 精确成交价(PriceC) → 分 */
export function moneyFromPriceC(qtyU: QtyU, priceC: PriceC): bigint {
  return divRoundHalfAwayFromZero(BigInt(Math.round(qtyU)) * BigInt(Math.round(priceC)), 1_000_000n);
}

/** 精确整数乘除 + 四舍五入（用于 k 值这类有理数系数） */
export function mulDivRound(a: bigint, b: bigint, c: bigint): bigint {
  return divRoundHalfAwayFromZero(a * b, c);
}
