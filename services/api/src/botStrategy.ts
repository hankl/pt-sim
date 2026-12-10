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
 * 机器人滚动报价的绝对保护区间（元/MWh），可在「比赛设置」页调整。
 * 真实报价以分块公允价为锚、最大偏差 80 元，这里的上下限只做最后裁剪，
 * 防止参数异常时报出引擎不允许的价格。
 */
export const BOT_ROLLING_PRICE_MIN = 100;
export const BOT_ROLLING_PRICE_MAX = 900;

/**
 * 6 个四小时标的的公允价锚（元/MWh），谷段低、峰段高。
 *
 * 由系统负荷曲线（`LOAD_PROFILE_MWH`）和 60 台煤/燃机组默认报价做日前现货出清得到
 * 的分块均价：
 *   00-04 320.0 · 04-08 326.3 · 08-12 346.3
 *   12-16 350.0 · 16-20 350.9 · 20-24 335.0
 *
 * 机器人围绕该锚点做有限偏差报价，不再在 100~900 内均匀乱报，
 * 从根源上消除「150 元卖单 / 680 元买单」这类偏离公允价 150~300 元的废单。
 */
export const BOT_ROLLING_BLOCK_ANCHOR_YUAN: readonly number[] = [320, 326.3, 346.3, 350, 350.9, 335];

/**
 * 报价偏差分层：
 *  - 70% 理性挂单：公允价 ±25 元/MWh；
 *  - 20% 博弈挂单：±50 元/MWh；
 *  - 10% 情绪/误操作：±80 元/MWh（仍然是有限偏差，不会出现极端废单）。
 */
export const BOT_ROLLING_PRICE_TIERS = [
  { weight: 0.7, minDeviationYuan: 0, maxDeviationYuan: 25 },
  { weight: 0.2, minDeviationYuan: 25, maxDeviationYuan: 50 },
  { weight: 0.1, minDeviationYuan: 50, maxDeviationYuan: 80 },
] as const;

/**
 * 机器人分批进场节奏：进入滚动阶段后先留 5~10 秒缓冲期，
 * 之后每 2~5 秒唤醒 2~4 个机器人各执行一笔动作，
 * 避免开盘瞬间把全部挂单一次性砸进盘口。
 */
export const BOT_ROLLING_OPEN_BUFFER_MIN_MS = 5_000;
export const BOT_ROLLING_OPEN_BUFFER_MAX_MS = 10_000;
export const BOT_ROLLING_BEAT_MIN_MS = 2_000;
export const BOT_ROLLING_BEAT_MAX_MS = 5_000;
export const BOT_ROLLING_BEAT_MIN_BOTS = 2;
export const BOT_ROLLING_BEAT_MAX_BOTS = 4;

/** Fisher–Yates 洗牌；注入 rand 便于复现和测试 */
export function shuffleInPlace<T>(items: T[], rand: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}

/** 某个四小时标的的公允价锚（元/MWh） */
export function botRollingAnchorYuan(blockNo: number): number {
  return BOT_ROLLING_BLOCK_ANCHOR_YUAN[blockNo] ?? BOT_ROLLING_BLOCK_ANCHOR_YUAN[0]!;
}

/**
 * 锚定分块公允价的机器人挂单价（返回 priceX10 = 元/MWh × 10）。
 *
 * 先按 70/20/10 抽偏差档位，再在 ±档位上限内均匀取偏差；
 * 最后用 `minYuan/maxYuan`（比赛设置里的保护区间）裁剪，保证永远在引擎允许范围内。
 */
export function botRollingPriceX10(
  blockNo: number,
  minYuan: number,
  maxYuan: number,
  rand: () => number,
): number {
  const tierRoll = rand();
  const tier =
    tierRoll < BOT_ROLLING_PRICE_TIERS[0].weight
      ? BOT_ROLLING_PRICE_TIERS[0]
      : tierRoll < BOT_ROLLING_PRICE_TIERS[0].weight + BOT_ROLLING_PRICE_TIERS[1].weight
        ? BOT_ROLLING_PRICE_TIERS[1]
        : BOT_ROLLING_PRICE_TIERS[2];

  // 每个档位只取该档的环带（如博弈档取 25~50），保证实际落在
  // ±25 / ±50 / ±80 三个区间的比例就是 70% / 20% / 10%。
  const magnitude =
    tier.minDeviationYuan + rand() * (tier.maxDeviationYuan - tier.minDeviationYuan);
  const deviation = (rand() < 0.5 ? -1 : 1) * magnitude;
  const lo = Math.min(minYuan, maxYuan);
  const hi = Math.max(minYuan, maxYuan);
  const priceYuan = Math.min(hi, Math.max(lo, botRollingAnchorYuan(blockNo) + deviation));
  return Math.round(priceYuan * 10);
}

export function botRollingQty(maxAvailMwh: number, blockQuotaMwh: number, rand: () => number): number {
  if (maxAvailMwh <= 0 || blockQuotaMwh <= 0) return 0;

  const target = blockQuotaMwh * BOT_ROLLING_QUOTA_FRACTION * (1 + (rand() * 2 - 1) * BOT_ROLLING_JITTER);
  const snapped =
    Math.floor(Math.min(target, maxAvailMwh) / BOT_ROLLING_STEP_MWH) * BOT_ROLLING_STEP_MWH;

  // 剩余额度不足一个整手时，能挂多少挂多少，避免机器人永远挂不出单
  return snapped >= BOT_ROLLING_STEP_MWH ? snapped : maxAvailMwh;
}