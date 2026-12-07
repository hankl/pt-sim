import { INTERVALS_PER_DAY, ROLLING_BLOCK_HOURS } from '../config/params.js';
import { MWH, type QtyU } from '../common/fixed.js';

/**
 * 基荷合约曲线：成交电量在全天均分。
 * 每小时 = Q/24、每 15min = Q/96；取整残差（< 96 微 MWh）由最后一个时段吸收，
 * 保证 Σ 曲线 ≡ 成交电量（结算守恒的前提）。
 */
export function baseContractCurve(qtyU: QtyU): QtyU[] {
  const per = Math.floor(qtyU / INTERVALS_PER_DAY);
  const curve = new Array<QtyU>(INTERVALS_PER_DAY).fill(per);
  curve[INTERVALS_PER_DAY - 1] = per + (qtyU - per * INTERVALS_PER_DAY);
  return curve;
}

export const INTERVALS_PER_BLOCK = ROLLING_BLOCK_HOURS * 4; // 16

/**
 * 四小时滚动撮合成交曲线：在所选范围的 16 个 15min 时段内均分，
 * 其余时段为 0。残差同样由该范围最后一个时段吸收。
 */
export function rollingContractCurve(qtyU: QtyU, blockNo: number): QtyU[] {
  if (!Number.isInteger(blockNo) || blockNo < 0 || blockNo > 5) {
    throw new Error(`blockNo 须为 0~5，当前 ${blockNo}`);
  }
  const curve = new Array<QtyU>(INTERVALS_PER_DAY).fill(0);
  const start = blockNo * INTERVALS_PER_BLOCK;
  const per = Math.floor(qtyU / INTERVALS_PER_BLOCK);
  for (let i = 0; i < INTERVALS_PER_BLOCK; i++) curve[start + i] = per;
  curve[start + INTERVALS_PER_BLOCK - 1] = per + (qtyU - per * INTERVALS_PER_BLOCK);
  return curve;
}

/** 把若干条曲线逐点相加（同一资源的已发布合约汇总） */
export function addCurves(...curves: QtyU[][]): QtyU[] {
  const out = new Array<QtyU>(INTERVALS_PER_DAY).fill(0);
  for (const c of curves) {
    if (c.length !== INTERVALS_PER_DAY) throw new Error('curve length must be 96');
    for (let i = 0; i < INTERVALS_PER_DAY; i++) out[i]! += c[i]!;
  }
  return out;
}

/** 某范围内 16 个时段之和（额度引擎用它把曲线折算回 MWh） */
export function blockQtyU(curve: readonly QtyU[], blockNo: number): QtyU {
  const start = blockNo * INTERVALS_PER_BLOCK;
  let s = 0;
  for (let i = 0; i < INTERVALS_PER_BLOCK; i++) s += curve[start + i]!;
  return s;
}

export function dayQtyU(curve: readonly QtyU[]): QtyU {
  return curve.reduce((s, x) => s + x, 0);
}

/** 整数 MWh 上限（下单步长 1 MWh），向下取整 */
export function maxWholeMwh(qtyU: QtyU): number {
  return Math.floor(qtyU / MWH);
}
