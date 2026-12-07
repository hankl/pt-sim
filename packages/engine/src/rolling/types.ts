import type { Side } from '../common/types.js';
import type { QtyU } from '../common/fixed.js';
import type { ResourceKind } from '../config/params.js';

export type Bucket = 'FORWARD' | 'REVERSE';

export type OrderStatus = 'OPEN' | 'PARTIAL' | 'FILLED' | 'CANCELLED' | 'EXPIRED';

export interface RollingResource {
  resourceId: string;
  teamId: string;
  kind: ResourceKind;
}

/** 盘口/订单上的订单对象（可变：filled 由撮合推进） */
export interface BookOrder {
  id: string;
  /** 全局单调受理序号 —— 时间优先的唯一依据 */
  seq: number;
  blockNo: number;
  resourceId: string;
  teamId: string;
  kind: ResourceKind;
  side: Side;
  priceX10: number;
  qty: number;
  filled: number;
  status: OrderStatus;
  bucket: Bucket;
  createdAtMs: number;
}

export interface RollingTrade {
  id: string;
  seq: number;
  blockNo: number;
  buyOrderId: string;
  sellOrderId: string;
  buyResourceId: string;
  sellResourceId: string;
  qty: number;
  /** 在簿价（被动方价格），0.01 元/MWh */
  priceC: number;
  /** 主动方方向 */
  takerSide: Side;
  atMs: number;
}

export type RollingEvent =
  | { type: 'ORDER_ACCEPTED'; order: BookOrder }
  | { type: 'FILL'; trade: RollingTrade }
  | { type: 'ORDER_FILLED'; orderId: string }
  | { type: 'ORDER_PARTIAL'; orderId: string; filled: number; remaining: number }
  | { type: 'ORDER_CANCELLED'; orderId: string; releasedQty: number; reason: 'USER' | 'FLIP' | 'EXPIRE' }
  | { type: 'DIRECTION_FLIPPED'; teamId: string; blockNo: number; direction: Bucket; cancelledOrderIds: string[] };

export interface DepthLevel {
  priceX10: number;
  qty: number;
  orderCount: number;
}

export interface DepthSnapshot {
  blockNo: number;
  bids: DepthLevel[];
  asks: DepthLevel[];
  /** 最优买卖价（盘口不相交的直观体现） */
  bestBidX10: number | null;
  bestAskX10: number | null;
}

export interface QuotaDetail {
  qcapU: QtyU;
  q0U: QtyU;
  netU: QtyU;
  filledForward: number;
  filledReverse: number;
  restingForward: number;
  restingReverse: number;
  forwardAvailU: QtyU;
  reverseAvailU: QtyU;
  maxForwardOrderMwh: number;
  maxReverseOrderMwh: number;
}

/** 「前序场次已正式发布」的净仓位提供者（基荷合约曲线在某范围的合计） */
export type PublishedPositionFn = (resourceId: string, blockNo: number) => QtyU;
