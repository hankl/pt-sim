/**
 * 竞赛参数 —— 全部来自《12.11 第四届“臻善杯”电力交易模拟大赛参数公告》
 * （54 人场：27 发电商 + 27 售电商）与《参赛指南》表4/5/7/9/11。
 * 仿真平台的一切规则判定只读这里，不散落魔法数字。
 */

export const INTERVALS_PER_DAY = 96;
export const HOURS_PER_DAY = 24;
export const ROLLING_BLOCK_HOURS = 4;
export const ROLLING_BLOCKS = 6;

export type ResourceKind = 'COAL' | 'GAS' | 'LOAD';

export interface UnitSpec {
  kind: ResourceKind;
  node: number;
  capMw: number;
  /** 全天交易额度（= capMw × 有效时长 × 交易容量比例） */
  dayQuotaMwh: number;
  blockQuotaMwh: number;
}

export const RESOURCES: Record<ResourceKind, UnitSpec> = {
  COAL: { kind: 'COAL', node: 2, capMw: 600, dayQuotaMwh: 14_400, blockQuotaMwh: 2_400 },
  GAS: { kind: 'GAS', node: 1, capMw: 400, dayQuotaMwh: 9_600, blockQuotaMwh: 1_600 },
  LOAD: { kind: 'LOAD', node: 3, capMw: 720, dayQuotaMwh: 17_280, blockQuotaMwh: 2_880 },
};

export interface UnitTech {
  minMw: number;
  maxMw: number;
  /** MW/min */
  rampUpMwPerMin: number;
  rampDownMwPerMin: number;
  minUpMin: number;
  minDownMin: number;
  startupWaitMin: number;
  startupCostYuan: number;
  shutdownCostYuan: number;
}

export const UNIT_TECH: Record<'COAL' | 'GAS', UnitTech> = {
  COAL: {
    minMw: 240,
    maxMw: 600,
    rampUpMwPerMin: 9,
    rampDownMwPerMin: 9,
    minUpMin: 360,
    minDownMin: 360,
    startupWaitMin: 0,
    startupCostYuan: 300_000,
    shutdownCostYuan: 0,
  },
  GAS: {
    minMw: 80,
    maxMw: 400,
    rampUpMwPerMin: 15,
    rampDownMwPerMin: 15,
    minUpMin: 120,
    minDownMin: 120,
    startupWaitMin: 0,
    startupCostYuan: 120_000,
    shutdownCostYuan: 0,
  },
};

/** 燃料成本：[a, b, c] 表示 a + bP + cP²，P 为 MW */
export const FUEL = {
  COAL: { a: 10, b: 0.22, c: 0.0002, unit: 'tce/h', priceYuanPerUnit: 1_000 },
  GAS: { a: 500, b: 162, c: 0.06, unit: 'Nm3/h', priceYuanPerUnit: 2.3 },
} as const;

export const NETWORK = {
  baseMva: 100,
  refNode: 1,
  nodes: [1, 2, 3],
  lines: [
    { id: 'L12', from: 1, to: 2, xPu: 0.00045, limitMw: 11_600 },
    { id: 'L23', from: 2, to: 3, xPu: 0.0003, limitMw: 11_900 },
    { id: 'L13', from: 1, to: 3, xPu: 0.00045, limitMw: 8_700 },
  ],
} as const;

export const RESERVE = { upMw: 500, downMw: 500, unitUpCapMw: 300, unitDownCapMw: 300 };

export const INITIAL_STATE: Record<'COAL' | 'GAS', { on: boolean; mw: number; elapsedMin: number }> = {
  COAL: { on: true, mw: 240, elapsedMin: 360 },
  GAS: { on: false, mw: 0, elapsedMin: 120 },
};

export const SYSTEM = {
  teams: 54,
  teamsPerSide: 27,
  totalCapacityMw: 27_000,
  maxPurchaseMw: 19_440,
  peakLoadMw: 16_200,
  valleyLoadMw: 9_007.2,
  dayEnergyMwh: 307_457.1,
  singleLoadDayMwh: 11_387.3,
};

/** 中长期 · 集中竞价（全天基荷） */
export const BASE_AUCTION = {
  maxSegments: 5,
  minTotalQtyMwh: 2,
  qtyStepMwh: 1,
  minSegQtyMwh: 1,
  priceMinX10: 2_000,
  priceMaxX10: 8_000,
  priceStepX10: 1,
  capacityRatio: 1,
  allowFlip: false,
} as const;

/** 中长期 · 四小时滚动撮合 */
export const ROLLING = {
  minOrderQtyMwh: 2,
  qtyStepMwh: 1,
  priceMinX10: 2_000,
  priceMaxX10: 8_000,
  priceStepX10: 1,
  capacityRatio: 1,
  allowFlip: true,
  flipCooldownSec: 180,
} as const;

/** 日前申报 */
export const DAY_AHEAD = {
  maxSegments: 5,
  mwStep: 1,
  priceMinX10: 2_000,
  priceMaxX10: 8_000,
  priceStepX10: 1,
  loadPoints: 96,
  loadLowerRatio: 0.9,
  loadUpperRatio: 1.1,
  // 公告原文：720 MW 购电容量只用于中长期交易额度，不作为日前申报上限；
  // 日前申报仅按「冻结实时电量 ×90%~110%」逐点校验，因此这里没有单点上限。
  loadQtyStepMwh: 0.1,
} as const;

/** 默认申报（公告三（三）） */
export const DEFAULT_BIDS = {
  COAL: [
    { endMw: 240, priceX10: 3_000 },
    { endMw: 330, priceX10: 3_100 },
    { endMw: 420, priceX10: 3_200 },
    { endMw: 510, priceX10: 3_400 },
    { endMw: 600, priceX10: 3_500 },
  ],
  GAS: [
    { endMw: 80, priceX10: 3_900 },
    { endMw: 160, priceX10: 4_000 },
    { endMw: 240, priceX10: 4_050 },
    { endMw: 320, priceX10: 4_150 },
    { endMw: 400, priceX10: 4_250 },
  ],
} as const;

/** 结算参数（公告四） */
export const SETTLEMENT = {
  kMechanism: { minOutputRatio: 0.4, coalMaxMw: 600, intervalHours: 0.25, minRecognizedMwh: 60 },
  genRecycle: { lowerRatio: 0.6, upperRatio: 1.2, multiplier: 1.2, lowPositionExemptMwh: 2_880 },
  loadRecycle: { lowerRatio: 0.8, upperRatio: 1.2, multiplier: 1.2 },
  loadDaDeviation: { lowerRatio: 0.95, upperRatio: 1.05 },
  startupCompensation: { enabled: true, shutdownCompensation: false },
} as const;
