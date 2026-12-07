import type { Side } from '../common/types.js';
import type { BookOrder, DepthLevel, DepthSnapshot } from './types.js';

interface Level {
  priceX10: number;
  /** FIFO：时间优先由入队顺序保证 */
  orders: BookOrder[];
}

/**
 * 单标的限价盘口。只负责「按价格优先、时间优先」维护队列，
 * 不涉及额度、场次与冷却 —— 那些在 RollingMarket 里。
 *
 * 不变量（测试守护）：任一时刻 bestBid.price < bestAsk.price（永不相交）。
 */
export class OrderBook {
  readonly blockNo: number;
  private bids: Level[] = []; // 价格降序
  private asks: Level[] = []; // 价格升序

  constructor(blockNo: number) {
    this.blockNo = blockNo;
  }

  private levelsOf(side: Side): Level[] {
    return side === 'BUY' ? this.bids : this.asks;
  }

  /** 买盘取最优卖价，卖盘取最优买价 */
  bestOpposite(side: Side): BookOrder | undefined {
    const lv = side === 'BUY' ? this.asks : this.bids;
    return lv[0]?.orders[0];
  }

  bestPrice(side: Side): number | null {
    const lv = this.levelsOf(side);
    return lv[0]?.priceX10 ?? null;
  }

  /** 新单（剩余量）入簿：同价排队尾 */
  insert(order: BookOrder): void {
    const levels = this.levelsOf(order.side);
    const better = (a: number, b: number) => (order.side === 'BUY' ? a > b : a < b);
    let idx = levels.findIndex((l) => l.priceX10 === order.priceX10);
    if (idx >= 0) {
      levels[idx]!.orders.push(order);
      return;
    }
    idx = levels.findIndex((l) => better(order.priceX10, l.priceX10));
    if (idx < 0) idx = levels.length;
    levels.splice(idx, 0, { priceX10: order.priceX10, orders: [order] });
  }

  /** 从簿中摘除（撤单 / 全部成交） */
  remove(order: BookOrder): void {
    const levels = this.levelsOf(order.side);
    const idx = levels.findIndex((l) => l.priceX10 === order.priceX10);
    if (idx < 0) return;
    const level = levels[idx]!;
    const i = level.orders.findIndex((o) => o.id === order.id);
    if (i < 0) return;
    level.orders.splice(i, 1);
    if (level.orders.length === 0) levels.splice(idx, 1);
  }

  /** 成交后推进被动方订单；成交完全部摘除 */
  consume(order: BookOrder, qty: number): void {
    order.filled += qty;
    if (order.filled >= order.qty) {
      order.status = 'FILLED';
      this.remove(order);
    } else {
      order.status = 'PARTIAL';
    }
  }

  depth(limit = 10): DepthSnapshot {
    const agg = (levels: Level[]): DepthLevel[] =>
      levels.slice(0, limit).map((l) => ({
        priceX10: l.priceX10,
        qty: l.orders.reduce((s, o) => s + (o.qty - o.filled), 0),
        orderCount: l.orders.length,
      }));
    return {
      blockNo: this.blockNo,
      bids: agg(this.bids),
      asks: agg(this.asks),
      bestBidX10: this.bestPrice('BUY'),
      bestAskX10: this.bestPrice('SELL'),
    };
  }

  /** 遍历在簿订单（供 UI / 换向撤单使用） */
  restingOrders(): BookOrder[] {
    return [...this.bids, ...this.asks].flatMap((l) => l.orders);
  }

  get isCrossed(): boolean {
    const b = this.bestPrice('BUY');
    const a = this.bestPrice('SELL');
    return b !== null && a !== null && b >= a;
  }
}
