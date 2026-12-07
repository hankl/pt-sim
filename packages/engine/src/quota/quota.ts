import { MWH, type QtyU } from '../common/fixed.js';

/** 正向 = 发电初始卖出 / 负荷初始买入；反向 = 买回 / 转卖 */
export interface QuotaState {
  /** 本场该资源在该标的的额度上限 */
  qcapU: QtyU;
  /** 前序场次已正式发布、且落在该标的的净仓位（正 = 顺向净仓） */
  q0U: QtyU;
  filledForwardU: QtyU;
  filledReverseU: QtyU;
  restingForwardU: QtyU;
  restingReverseU: QtyU;
}

export interface QuotaView {
  /** 当前净仓位 = q0 + 正向成交 − 反向成交 */
  netU: QtyU;
  forwardAvailU: QtyU;
  reverseAvailU: QtyU;
  /** 下单步长 1 MWh → 页面「当前最多可报」 */
  maxForwardOrderMwh: number;
  maxReverseOrderMwh: number;
}

/**
 * 额度引擎（指南三（二）2）。
 *
 *   净仓位     net = Q0 + 正向成交 − 反向成交
 *   正向可用   = Qcap − net − 正向在簿未成交
 *   反向可用   = max(0, Q0 − 反向成交 − 反向在簿未成交)
 *
 * 反向额度只能冲减「前序场次已正式发布」的净仓位，不能开出反向净仓；
 * 因此 Q0 = 0 的资源在本场没有可买回/可转卖的额度（与指南一致）。
 *
 * 验算（指南原文例）：Qcap=100, Q0=60，挂卖 15 成交 10 余 5
 *   net = 70 → 正向可用 = 100−70−5 = 25 ✓
 *   换向后：反向可用 = 60 → 买回 20 后 = 40 ✓，发布后 net = 60+10−20 = 50 ✓
 */
export function quotaView(s: QuotaState): QuotaView {
  const netU = s.q0U + s.filledForwardU - s.filledReverseU;
  const forwardAvailU = Math.max(0, s.qcapU - netU - s.restingForwardU);
  const reverseAvailU = Math.max(0, s.q0U - s.filledReverseU - s.restingReverseU);
  return {
    netU,
    forwardAvailU,
    reverseAvailU,
    maxForwardOrderMwh: Math.floor(forwardAvailU / MWH),
    maxReverseOrderMwh: Math.floor(reverseAvailU / MWH),
  };
}

/** 下单前校验：返回 null 表示通过，否则给出可报上限 */
export function checkQuota(
  view: QuotaView,
  bucket: 'FORWARD' | 'REVERSE',
  qtyMwh: number,
): { maxAllowed: number } | null {
  const max = bucket === 'FORWARD' ? view.maxForwardOrderMwh : view.maxReverseOrderMwh;
  return qtyMwh <= max ? null : { maxAllowed: max };
}
