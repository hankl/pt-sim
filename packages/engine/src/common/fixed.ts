/**
 * 全项目定点数约定 —— 禁止用浮点承载价格/金额/合同电量。
 *
 *  - 电量 QtyU    : 微 MWh（1e-6 MWh）整数。基荷 8000/96 这类均分由整数除法+残差吸收保证守恒。
 *  - 申报价 PriceX10: 0.1 元/MWh 整数（公告步长 0.1）。
 *  - 成交价 PriceC : 0.01 元/MWh 整数。两侧边际价取算术平均后恰好落在 0.01 上
 *                    （(a+b)/2 ×10 分位 = (ax10+bx10)*5 分位），无需再做舍入。
 *  - 金额 Cents   : 分（bigint）。1 分 = 1e-2 元。
 */

export type QtyU = number;
export type PriceX10 = number;
export type PriceC = number;

/** 1 MWh = 1_000_000 微 MWh */
export const MWH: QtyU = 1_000_000;

export function mwh(v: number): QtyU {
  return Math.round(v * MWH);
}

export function toMwh(u: QtyU): number {
  return u / MWH;
}

/** 0.1 元/MWh → 0.01 元/MWh */
export function priceX10ToC(p: PriceX10): PriceC {
  return p * 10;
}

/**
 * 边际统一出清价 = (购方边际价 + 售方边际价) / 2，结果精确落在 PriceC 上。
 * 例：3330 与 3330 → 33300（=333.00 元/MWh）。
 */
export function clearPriceC(buyMarginalX10: PriceX10, sellMarginalX10: PriceX10): PriceC {
  return (buyMarginalX10 + sellMarginalX10) * 5;
}

/** 金额 = 电量 × 单价，四舍五入（远离零）到分。 */
export function moneyCents(qtyU: QtyU, priceC: PriceC): bigint {
  const prod = BigInt(Math.round(qtyU)) * BigInt(Math.round(priceC));
  return divRoundHalfAwayFromZero(prod, 1_000_000n);
}

export function divRoundHalfAwayFromZero(a: bigint, b: bigint): bigint {
  const neg = a < 0n;
  const abs = neg ? -a : a;
  const q = (abs + b / 2n) / b;
  return neg ? -q : q;
}

export function sumCents(xs: Iterable<bigint>): bigint {
  let s = 0n;
  for (const x of xs) s += x;
  return s;
}

export function yuanToCents(y: number): bigint {
  return BigInt(Math.round(y * 100));
}

export function fmtYuan(c: bigint): string {
  const neg = c < 0n;
  const abs = neg ? -c : c;
  const int = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${int}.${frac}`;
}

/** 0.01 元/MWh → "333.00" */
export function fmtPrice(c: PriceC): string {
  return (c / 100).toFixed(2);
}
