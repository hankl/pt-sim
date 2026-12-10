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
export const BOT_ROLLING_PRICE_MIN = 200;
export const BOT_ROLLING_PRICE_MAX = 800;

/**
 * 6 个四小时标的的公允价锚（元/MWh），谷段低、峰段高。
 *
 * 由系统负荷曲线（`LOAD_PROFILE_MWH`，×27）和 27+27 台煤/燃机组默认报价做日前
 * 现货出清得到的分块均价：
 *   00-04 320.0 · 04-08 327.0 · 08-12 346.5
 *   12-16 350.0 · 16-20 350.7 · 20-24 336.6
 *
 * 机器人围绕该锚点做有限偏差报价，不再在 200~800 内均匀乱报，
 * 从根源上消除「150 元卖单 / 680 元买单」这类偏离公允价 150~300 元的废单。
 */
export const BOT_ROLLING_BLOCK_ANCHOR_YUAN: readonly number[] = [320, 327, 346.5, 350, 350.7, 336.6];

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

export function botRollingQty(
  maxAvailMwh: number,
  blockQuotaMwh: number,
  rand: () => number,
  fraction = BOT_ROLLING_QUOTA_FRACTION,
): number {
  if (maxAvailMwh <= 0 || blockQuotaMwh <= 0) return 0;

  const target = blockQuotaMwh * fraction * (1 + (rand() * 2 - 1) * BOT_ROLLING_JITTER);
  const snapped =
    Math.floor(Math.min(target, maxAvailMwh) / BOT_ROLLING_STEP_MWH) * BOT_ROLLING_STEP_MWH;

  // 剩余额度不足一个整手时，能挂多少挂多少，避免机器人永远挂不出单
  return snapped >= BOT_ROLLING_STEP_MWH ? snapped : maxAvailMwh;
}
// ───────────────────────── 机器人画像 ─────────────────────────

export type GenBotStyle = 'BALANCED' | 'TAKER' | 'HOLDBACK' | 'PEAKER' | 'CONSERVATIVE';

export interface GenBotProfile {
  style: GenBotStyle;
  /** 基荷煤机申报量 / 日额度 */
  coalBaseOfferRatio: number;
  /** 基荷燃机申报量 / 日额度 */
  gasBaseOfferRatio: number;
  /** 基荷报价乘数（相对边际成本） */
  basePriceFactor: number;
  /** 滚动报价额外偏移（元/MWh，正 = 更想卖高） */
  rollingPriceBiasYuan: number;
  /** 每个心跳主动吃单的概率 */
  takeChance: number;
  /** 主动吃单的最低溢价（元/MWh） */
  takePremiumYuan: number;
  /** 滚动单笔占标的额度比例 */
  rollingQtyFraction: number;
  /** 煤机目标净仓区间（相对预计实时出电量） */
  netLowerRatio: number;
  netUpperRatio: number;
  /** 是否允许滚动买回/换向 */
  allowBuyback: boolean;
  /** 日前报价画像 */
  daStyle: 'COST' | 'COMPETITIVE' | 'PEAKER';
  daPriceFactor: number;
}

const GEN_STYLES: readonly GenBotStyle[] = [
  'BALANCED',
  'TAKER',
  'HOLDBACK',
  'PEAKER',
  'CONSERVATIVE',
  'BALANCED',
];

/** 由队伍编号确定画像；同一场次/重启后保持一致，不需要额外持久化 */
export function genBotProfile(teamId: string): GenBotProfile {
  const index = Number(teamId.replace(/\D/g, '')) || 1;
  const style = GEN_STYLES[(index - 1) % GEN_STYLES.length] ?? 'BALANCED';
  switch (style) {
    case 'TAKER':
      return {
        style,
        coalBaseOfferRatio: 0.95,
        gasBaseOfferRatio: 0.45,
        basePriceFactor: 1.02,
        rollingPriceBiasYuan: -3,
        takeChance: 0.9,
        takePremiumYuan: 8,
        rollingQtyFraction: 0.65,
        netLowerRatio: 0.65,
        netUpperRatio: 1.15,
        allowBuyback: true,
        daStyle: 'COMPETITIVE',
        daPriceFactor: 0.96,
      };
    case 'HOLDBACK':
      return {
        style,
        coalBaseOfferRatio: 0.55,
        gasBaseOfferRatio: 0.25,
        basePriceFactor: 1.35,
        rollingPriceBiasYuan: 15,
        takeChance: 0.25,
        takePremiumYuan: 20,
        rollingQtyFraction: 0.55,
        netLowerRatio: 0.6,
        netUpperRatio: 1.1,
        allowBuyback: true,
        daStyle: 'COST',
        daPriceFactor: 1.05,
      };
    case 'PEAKER':
      return {
        style,
        coalBaseOfferRatio: 0.7,
        gasBaseOfferRatio: 0.5,
        basePriceFactor: 1.15,
        rollingPriceBiasYuan: 8,
        takeChance: 0.6,
        takePremiumYuan: 12,
        rollingQtyFraction: 0.55,
        netLowerRatio: 0.6,
        netUpperRatio: 1.2,
        allowBuyback: false,
        daStyle: 'PEAKER',
        daPriceFactor: 1.05,
      };
    case 'CONSERVATIVE':
      return {
        style,
        coalBaseOfferRatio: 0.85,
        gasBaseOfferRatio: 0.3,
        basePriceFactor: 1.1,
        rollingPriceBiasYuan: 5,
        takeChance: 0.2,
        takePremiumYuan: 25,
        rollingQtyFraction: 0.4,
        netLowerRatio: 0.7,
        netUpperRatio: 1.1,
        allowBuyback: false,
        daStyle: 'COST',
        daPriceFactor: 1.02,
      };
    default:
      return {
        style: 'BALANCED',
        coalBaseOfferRatio: 1,
        gasBaseOfferRatio: 0.35,
        basePriceFactor: 1.05,
        rollingPriceBiasYuan: 0,
        takeChance: 0.45,
        takePremiumYuan: 15,
        rollingQtyFraction: 0.5,
        netLowerRatio: 0.6,
        netUpperRatio: 1.2,
        allowBuyback: true,
        daStyle: 'COST',
        daPriceFactor: 1,
      };
  }
}

export type RetBotStyle = 'BALANCED' | 'ARBITRAGE' | 'CONSERVATIVE' | 'AGGRESSIVE';

export interface RetBotProfile {
  style: RetBotStyle;
  /** 基荷锁仓比例（相对全天预计负荷） */
  baseLoadRatio: number;
  /** 基荷买价相对参考价的溢价（元/MWh） */
  baseBidPremiumYuan: number;
  /** 滚动单笔占标的额度比例 */
  rollingQtyFraction: number;
  /** 目标净仓区间（相对全天预计负荷） */
  targetLowerRatio: number;
  targetUpperRatio: number;
  /** 每次心跳主动低吸的概率 */
  takeBuyChance: number;
  /** 主动低吸的最低价差（最优卖价 <= 公允价 - 该值） */
  takeDiscountYuan: number;
  /** 换向高抛的最低价差（最优买价 >= 公允价 + 该值） */
  sellPremiumYuan: number;
  /** 换向低吸的最低价差（最优卖价 <= 公允价 - 该值） */
  buyDiscountYuan: number;
  allowFlip: boolean;
  /** 日前申报微调幅度（0.95~1.05 内） */
  daLoadFactor: number;
  daLoadStyle: 'FLAT' | 'TWEAK';
}

const RET_STYLES: readonly RetBotStyle[] = [
  'BALANCED',
  'ARBITRAGE',
  'CONSERVATIVE',
  'AGGRESSIVE',
  'BALANCED',
  'BALANCED',
];

export function retBotProfile(teamId: string): RetBotProfile {
  const index = Number(teamId.replace(/\D/g, '')) || 1;
  const style = RET_STYLES[(index - 1) % RET_STYLES.length] ?? 'BALANCED';
  switch (style) {
    case 'ARBITRAGE':
      return {
        style,
        baseLoadRatio: 0.83,
        baseBidPremiumYuan: 8,
        rollingQtyFraction: 0.55,
        targetLowerRatio: 0.8,
        targetUpperRatio: 1.2,
        takeBuyChance: 0.5,
        takeDiscountYuan: 12,
        sellPremiumYuan: 8,
        buyDiscountYuan: 8,
        allowFlip: true,
        daLoadFactor: 0.99,
        daLoadStyle: 'TWEAK',
      };
    case 'CONSERVATIVE':
      return {
        style,
        baseLoadRatio: 0.95,
        baseBidPremiumYuan: 15,
        rollingQtyFraction: 0.4,
        targetLowerRatio: 0.85,
        targetUpperRatio: 1.15,
        takeBuyChance: 0.2,
        takeDiscountYuan: 8,
        sellPremiumYuan: 25,
        buyDiscountYuan: 25,
        allowFlip: false,
        daLoadFactor: 1,
        daLoadStyle: 'FLAT',
      };
    case 'AGGRESSIVE':
      return {
        style,
        baseLoadRatio: 0.83,
        baseBidPremiumYuan: 20,
        rollingQtyFraction: 0.65,
        targetLowerRatio: 0.8,
        targetUpperRatio: 1.2,
        takeBuyChance: 0.7,
        takeDiscountYuan: 8,
        sellPremiumYuan: 10,
        buyDiscountYuan: 10,
        allowFlip: true,
        daLoadFactor: 1.01,
        daLoadStyle: 'TWEAK',
      };
    default:
      return {
        style: 'BALANCED',
        baseLoadRatio: 0.9,
        baseBidPremiumYuan: 10,
        rollingQtyFraction: 0.5,
        targetLowerRatio: 0.8,
        targetUpperRatio: 1.2,
        takeBuyChance: 0.4,
        takeDiscountYuan: 10,
        sellPremiumYuan: 20,
        buyDiscountYuan: 20,
        allowFlip: false,
        daLoadFactor: 1,
        daLoadStyle: 'FLAT',
      };
  }
}

/** 保证画像偏移后的滚动报价仍然不偏离分块公允价 ±80 元/MWh */
export function clampBotRollingPriceX10(blockNo: number, priceX10: number, biasYuan = 0): number {
  const anchor10 = Math.round(botRollingAnchorYuan(blockNo) * 10);
  const biased = priceX10 + Math.round(biasYuan * 10);
  return Math.min(anchor10 + 800, Math.max(anchor10 - 800, biased));
}
