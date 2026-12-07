export type Side = 'BUY' | 'SELL';

/** 集中竞价：某资源的一次申报书（1~5 段） */
export interface Declaration {
  resourceId: string;
  side: Side;
  /** 未使用的段留空（qty = 0），校验与出清前会被过滤 */
  segments: Array<{ qty: number; priceX10: number }>;
}

export interface Fill {
  resourceId: string;
  /** 成交量，整数 MWh */
  qty: number;
  /** 成交价（统一价），0.01 元/MWh */
  priceC: number;
}

/** 边际档位诊断信息：前端展示「为什么是这个价」 */
export interface MarginalInfo {
  priceX10: number;
  /** 该价位申报总量 */
  declaredQty: number;
  /** 该价位实际成交总量 */
  matchedQty: number;
  mode: 'FULL' | 'PRO_RATA';
  /** PRO_RATA 时的逐资源结果 */
  allocation?: Array<{ resourceId: string; qty: number }>;
}

export interface ClearingResult {
  /** 成交总量 MWh */
  volume: number;
  /** 统一出清价；无成交时为 null */
  priceC: number | null;
  buyMarginalX10: number | null;
  sellMarginalX10: number | null;
  fills: Fill[];
  marginal: { buy: MarginalInfo | null; sell: MarginalInfo | null };
  /** 未成交的申报总量，便于 UI 提示 */
  unmatched: { buy: number; sell: number };
}
