import type { PriceC, PriceX10 } from '../common/fixed.js';
import type { ResourceKind } from '../config/params.js';

export interface GenBidSegment {
  /** 该段结束出力（MW），首段从 0 开始 */
  endMw: number;
  priceX10: PriceX10;
}

export interface GenBid {
  unitId: string;
  node: number;
  kind: 'COAL' | 'GAS';
  segments: GenBidSegment[];
}

export interface SpotUnit {
  unitId: string;
  node: number;
  kind: 'COAL' | 'GAS';
  minMw: number;
  maxMw: number;
  rampUpMwPerInterval: number;
  rampDownMwPerInterval: number;
  minUpIntervals: number;
  minDownIntervals: number;
  startupCostYuan: number;
  initialOn: boolean;
  initialMw: number;
  /** 初始已连续开/停机时长（时段数） */
  initialElapsedIntervals: number;
  /** 启停补偿（= 启动费用），由管理员参数给出 */
  compensationYuan: number;
}

export interface SpotIntervalResult {
  index: number;
  loadMw: number;
  outputMw: Record<string, number>;
  /** 节点边际电价（0.01 元/MWh） */
  nodePriceC: Record<number, PriceC>;
  /** 发电出清电量加权的统一电价 */
  uniformPriceC: PriceC;
  /** 系统购电成本（元），仅用于校核 */
  totalCostYuan: number;
  /** 是否出现网络阻塞 */
  congested: boolean;
  /** 阻塞线路与影子价格（元/MWh） */
  binding?: { lineId: string; shadowYuan: number };
}

export interface SpotClearingResult {
  mode: 'STACK' | 'NETWORK';
  intervals: SpotIntervalResult[];
  /** [unitId][interval] 开停机 */
  commitment: Record<string, boolean[]>;
  /** 当日新发生的启动次数 */
  startups: Record<string, number>;
  checks: {
    reserveUpOk: boolean;
    reserveDownOk: boolean;
    rampOk: boolean;
    /** 不可行时段（无法满足负荷） */
    infeasibleIntervals: number[];
    /** 越限线路（潮流绝对值的最大值与限额对照） */
    maxFlowMw: Record<string, number>;
  };
}
