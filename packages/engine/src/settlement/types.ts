import type { PriceC, QtyU } from '../common/fixed.js';
import type { ResourceKind } from '../config/params.js';

/** 一笔已发布的中长期合约（15min 颗粒度，逐笔保留原价与买卖方向） */
export interface ContractLot {
  /** 0..95 */
  interval: number;
  /** 电量（正数，绝对值），微 MWh */
  qtyU: QtyU;
  /** 原成交价，0.01 元/MWh */
  priceC: PriceC;
  /** +1 = 顺向（发电卖出 / 负荷买入）；−1 = 反向（买回 / 转卖） */
  naturalSign: 1 | -1;
}

export interface ResourceSettlementInput {
  resourceId: string;
  teamId: string;
  kind: ResourceKind;
  node: number;
  /** 中长期合约（逐笔） */
  contracts: ContractLot[];
  /** 日前出清电量 96 点 */
  daU: QtyU[];
  /** 实时出清电量 96 点 */
  rtU: QtyU[];
  daNodePriceC: PriceC[];
  daUniformPriceC: PriceC[];
  rtNodePriceC: PriceC[];
  rtUniformPriceC: PriceC[];
  /** 当日实际发生的启动次数（交付日前已开机的不计） */
  startupCount: number;
}

export type BillCategory =
  | 'CONTRACT_ENERGY'
  | 'NODE_SPREAD'
  | 'DA_DEVIATION'
  | 'RT_DEVIATION'
  | 'COAL_K_DIRECT'
  | 'COAL_K_ALLOC'
  | 'GEN_MIDTERM_RECYCLE'
  | 'LOAD_MIDTERM_RECYCLE'
  | 'LOAD_DA_DEVIATION_RECYCLE'
  | 'RECYCLE_RETURN'
  | 'STARTUP_COMPENSATION'
  | 'STARTUP_COMPENSATION_ALLOC'
  | 'STRUCTURAL_DEVIATION'
  | 'VOLUME_PRICE_IMBALANCE';

/** 自身经营成本科目（不计入市场收支） */
export type CostCategory = 'FUEL_COST' | 'STARTUP_COST';

export interface BillItem {
  category: BillCategory;
  /** 正 = 应收，负 = 应付 */
  amountCents: bigint;
  /** 计算说明的中间量，直接渲染到「计算说明」弹窗 */
  detail?: Record<string, string | number>;
}

export interface IntervalBill {
  interval: number;
  /** 与 BillItem 同口径，逐基础点 */
  items: Array<{ category: BillCategory; amountCents: bigint }>;
}

export interface ResourceBill {
  resourceId: string;
  teamId: string;
  kind: ResourceKind;
  items: BillItem[];
  intervalItems: IntervalBill[];
  totals: {
    receivableCents: bigint;
    payableCents: bigint;
    /** 应收 − 应付（发电商「市场净收入」/ 售电商「净购电费用」取负） */
    marketNetCents: bigint;
    fuelCostCents: bigint;
    startupCostCents: bigint;
    ownCostCents: bigint;
    /** 发电商经营收益；负荷为 null */
    operatingProfitCents: bigint | null;
    /** 售电商净购电费用；发电为 null */
    netPurchaseCostCents: bigint | null;
    /** 售电商综合平均购电成本（元/MWh）；发电为 null */
    avgPurchasePriceYuan: number | null;
    /** 当日实时出清电量（MWh） */
    rtDayMwh: number;
  };
}

export interface SettlementPools {
  /** 煤机 k 机制：直接环节收取额（正 = 市场收取） */
  coalKDirectCents: bigint;
  /** 煤机 k 机制：剩余分摊额（正 = 市场收取） */
  coalKAllocCents: bigint;
  genMidtermRecycleCents: bigint;
  loadMidtermRecycleCents: bigint;
  loadDaDeviationRecycleCents: bigint;
  startupCompensationCents: bigint;
  /** 结构性偏差（k 机制净收付，按日汇总） */
  structuralDeviationCents: bigint;
  /** 量价不平衡（基础电能量收支差额） */
  volumePriceImbalanceCents: bigint;
}

export interface BenchmarkPrices {
  /** 煤炭类中长期基准价（元/MWh），当日无正式成交时为 null */
  coalYuanPerMwh: number | null;
  /** 负荷类中长期基准价（元/MWh） */
  loadYuanPerMwh: number | null;
}

export interface SettlementResult {
  bills: ResourceBill[];
  pools: SettlementPools;
  benchmarks: BenchmarkPrices;
  checks: {
    /** 全部资源市场净收支之和，应为 0 */
    marketBalanceCents: bigint;
    balanced: boolean;
  };
}
