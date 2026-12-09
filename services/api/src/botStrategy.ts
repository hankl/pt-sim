/**
 * 机器人滚动挂单的拆量规则。
 *
 * 早期机器人每笔只挂 10~25 MWh，而单个四小时标的的额度上限是
 * 煤机 2400 / 燃机 1600 / 负荷 2880 MWh，一笔只占 1% 左右，盘口几乎没深度。
 * 现在按「标的额度上限的一半」拆单，再向下取整到 100 MWh：
 *
 *   煤机 2400 → 900~1000 MWh（受 Q0 占用后剩余额度约束）
 *   燃机 1600 →   700~800 MWh
 *   负荷 2880 → 1000~1100 MWh（受 Q0 占用后剩余额度约束）
 *
 * 挂单量永远不超过 `maxAvailMwh`（= 额度引擎算出的正向/反向可用），
 * 因此不会因为机器人拆量过大而触发额度不足。
 */
export const BOT_ROLLING_STEP_MWH = 100;
/** 单笔目标占标的额度上限的比例 */
export const BOT_ROLLING_QUOTA_FRACTION = 0.5;
/** 目标量的上下抖动幅度 */
const BOT_ROLLING_JITTER = 0.1;

/**
 * 机器人滚动挂单的报价区间（元/MWh），可在「比赛设置」页调整。
 * 必须在引擎允许的滚动价格区间内（ROLLING.priceMinX10/priceMaxX10）。
 */
export const BOT_ROLLING_PRICE_MIN = 100;
export const BOT_ROLLING_PRICE_MAX = 900;

/** 区间内均匀随机的挂单价（返回 priceX10 = 元/MWh × 10） */
export function botRollingPriceX10(minYuan: number, maxYuan: number, rand: () => number): number {
  const lo = Math.min(minYuan, maxYuan);
  const hi = Math.max(minYuan, maxYuan);
  return Math.round((lo + rand() * (hi - lo)) * 10);
}

export function botRollingQty(maxAvailMwh: number, blockQuotaMwh: number, rand: () => number): number {
  if (maxAvailMwh <= 0 || blockQuotaMwh <= 0) return 0;

  const target = blockQuotaMwh * BOT_ROLLING_QUOTA_FRACTION * (1 + (rand() * 2 - 1) * BOT_ROLLING_JITTER);
  const snapped =
    Math.floor(Math.min(target, maxAvailMwh) / BOT_ROLLING_STEP_MWH) * BOT_ROLLING_STEP_MWH;

  // 剩余额度不足一个整手时，能挂多少挂多少，避免机器人永远挂不出单
  return snapped >= BOT_ROLLING_STEP_MWH ? snapped : maxAvailMwh;
}