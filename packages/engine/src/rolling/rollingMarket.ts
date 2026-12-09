import { MWH, clearPriceC, type QtyU } from '../common/fixed.js';
import { RuleError, type RuleViolation } from '../common/errors.js';
import type { Side } from '../common/types.js';
import { ROLLING, ROLLING_BLOCKS, RESOURCES, type ResourceKind } from '../config/params.js';
import { OrderBook } from './orderBook.js';
import type {
  BookOrder,
  Bucket,
  DepthSnapshot,
  PublishedPositionFn,
  QuotaDetail,
  RollingEvent,
  RollingResource,
  RollingTrade,
} from './types.js';

export interface RollingMarketConfig {
  sessionId: string;
  resources: readonly RollingResource[];
  /** 前序场次（基荷集中竞价）已正式发布的净仓位，单位 QtyU */
  publishedPosition: PublishedPositionFn;
  /** 换向冷却，秒；0 表示不冷却（教学场景） */
  flipCooldownSec?: number;
  /** 每个资源在每个标的的额度上限（MWh），缺省按资源类型 */
  blockQuotaMwh?: Partial<Record<ResourceKind, number>>;
}

export interface RollingMarketSnapshot {
  sessionId: string;
  flipCooldownMs: number;
  seq: number;
  tradeSeq: number;
  closed: boolean;
  resources: RollingResource[];
  state: Array<{
    resourceId: string;
    blockNo: number;
    qcapU: QtyU;
    q0U: QtyU;
    filledForward: number;
    filledReverse: number;
    restingForward: number;
    restingReverse: number;
  }>;
  orders: BookOrder[];
  direction: Array<{ teamId: string; blockNo: number; bucket: Bucket }>;
  cooldown: Array<{ teamId: string; blockNo: number; untilMs: number }>;
  trades: RollingTrade[];
}

export interface SubmitOrderCmd {
  resourceId: string;
  blockNo: number;
  priceX10: number;
  qty: number;
  nowMs: number;
  orderId?: string;
  /** 期望方向对应的买卖侧，用于拦截前端过期状态下的误下单 */
  expectedSide?: Side;
}

export interface SubmitResult {
  order: BookOrder;
  trades: RollingTrade[];
  events: RollingEvent[];
}

interface ResourceBlockState {
  qcapU: QtyU;
  q0U: QtyU;
  filledForward: number;
  filledReverse: number;
  restingForward: number;
  restingReverse: number;
}

const key = (a: string, b: number) => `${a}#${b}`;

/** 发电商初始卖出、售电商初始买入 → 顺向方向 */
function sideOfDirection(direction: Bucket, kind: ResourceKind): Side {
  const forward: Side = kind === 'LOAD' ? 'BUY' : 'SELL';
  if (direction === 'FORWARD') return forward;
  return forward === 'BUY' ? 'SELL' : 'BUY';
}

/**
 * 四小时滚动撮合（指南三（二））。
 *
 * 规则要点，全部在这里落地：
 *  - 价格优先、时间优先（seq 单调）；
 *  - **在簿价成交**：成交价 = 被动挂单价，可以优于主动方限价；
 *  - 一次主动单可跨多档，逐笔成交、各保留原价；
 *  - 剩余量按自身价入簿，此时它成为被动方；
 *  - 发电商换向买回 / 售电商换向转卖，同一队煤+燃一起换、额度各自算；
 *  - 换向撤销本队在该标的全部挂单（含部分成交单的剩余量），已成交保留；
 *  - 换向冷却 180s，按标的独立计时。
 *
 * 单写者模型：所有命令同步执行，Node 单线程即串行，无需加锁。
 */
export class RollingMarket {
  readonly sessionId: string;
  private readonly resources = new Map<string, RollingResource>();
  private readonly state = new Map<string, ResourceBlockState>();
  private readonly books = new Map<number, OrderBook>();
  private readonly orders = new Map<string, BookOrder>();
  private readonly direction = new Map<string, Bucket>();
  private readonly cooldownUntilMs = new Map<string, number>();
  private readonly tradeLog: RollingTrade[] = [];
  private readonly flipCooldownMs: number;

  private seq = 0;
  private tradeSeq = 0;
  private closed = false;

  constructor(private readonly cfg: RollingMarketConfig) {
    this.sessionId = cfg.sessionId;
    this.flipCooldownMs = (cfg.flipCooldownSec ?? ROLLING.flipCooldownSec) * 1000;
    for (const r of cfg.resources) {
      this.resources.set(r.resourceId, r);
      for (let b = 0; b < ROLLING_BLOCKS; b++) {
        const quotaMwh = cfg.blockQuotaMwh?.[r.kind] ?? RESOURCES[r.kind].blockQuotaMwh;
        this.state.set(key(r.resourceId, b), {
          qcapU: quotaMwh * MWH,
          q0U: cfg.publishedPosition(r.resourceId, b),
          filledForward: 0,
          filledReverse: 0,
          restingForward: 0,
          restingReverse: 0,
        });
      }
    }
    for (let b = 0; b < ROLLING_BLOCKS; b++) this.books.set(b, new OrderBook(b));
  }

  // ───────────────────────────── 查询 ─────────────────────────────

  directionOf(teamId: string, blockNo: number): Bucket {
    return this.direction.get(key(teamId, blockNo)) ?? 'FORWARD';
  }

  /** 当前配置的换向冷却时长（秒），0 表示不冷却 */
  get flipCooldownSec(): number {
    return this.flipCooldownMs / 1000;
  }

  /** 该队在该标的的换向冷却截止时间（epoch ms）；0 表示从未换向 */
  flipCooldownUntilMs(teamId: string, blockNo: number): number {
    return this.cooldownUntilMs.get(key(teamId, blockNo)) ?? 0;
  }

  /** 换向冷却剩余秒数（向上取整），0 表示现在可以换向 */
  flipCooldownRemainingSec(teamId: string, blockNo: number, nowMs: number): number {
    const until = this.flipCooldownUntilMs(teamId, blockNo);
    return Math.max(0, Math.ceil((until - nowMs) / 1000));
  }

  sideOf(resourceId: string, blockNo: number): Side {
    const r = this.mustResource(resourceId);
    return sideOfDirection(this.directionOf(r.teamId, blockNo), r.kind);
  }

  quota(resourceId: string, blockNo: number): QuotaDetail {
    const s = this.mustState(resourceId, blockNo);
    const netU = s.q0U + s.filledForward * MWH - s.filledReverse * MWH;
    const forwardAvailU = Math.max(0, s.qcapU - netU - s.restingForward * MWH);
    const reverseAvailU = Math.max(0, s.q0U - s.filledReverse * MWH - s.restingReverse * MWH);
    return {
      qcapU: s.qcapU,
      q0U: s.q0U,
      netU,
      filledForward: s.filledForward,
      filledReverse: s.filledReverse,
      restingForward: s.restingForward,
      restingReverse: s.restingReverse,
      forwardAvailU,
      reverseAvailU,
      maxForwardOrderMwh: Math.floor(forwardAvailU / MWH),
      maxReverseOrderMwh: Math.floor(reverseAvailU / MWH),
    };
  }

  /** 盘口是否出现交叉（不变量，正常恒为 false） */
  isCrossed(blockNo: number): boolean {
    return this.mustBook(blockNo).isCrossed;
  }

  depth(blockNo: number, limit = 10): DepthSnapshot {
    return this.mustBook(blockNo).depth(limit);
  }

  trades(blockNo?: number): RollingTrade[] {
    return blockNo === undefined ? [...this.tradeLog] : this.tradeLog.filter((t) => t.blockNo === blockNo);
  }

  restingOrders(filter?: { teamId?: string; blockNo?: number; resourceId?: string }): BookOrder[] {
    const all = [...this.books.values()].flatMap((b) => b.restingOrders());
    return all.filter(
      (o) =>
        (!filter?.teamId || o.teamId === filter.teamId) &&
        (filter?.blockNo === undefined || o.blockNo === filter.blockNo) &&
        (!filter?.resourceId || o.resourceId === filter.resourceId),
    );
  }

  order(orderId: string): BookOrder | undefined {
    return this.orders.get(orderId);
  }

  /** 净仓位（MWh）：Q0 + 正向成交 − 反向成交 */
  netPositionMwh(resourceId: string, blockNo: number): number {
    const s = this.mustState(resourceId, blockNo);
    return s.q0U / MWH + s.filledForward - s.filledReverse;
  }

  // ───────────────────────────── 持久化 ─────────────────────────────

  /**
   * 导出可 JSON 序列化的完整盘口快照（挂单、额度账本、方向、冷却、成交）。
   * 用于服务重启后恢复正在进行的滚动撮合场次。
   */
  toSnapshot(): RollingMarketSnapshot {
    const states = [...this.state.entries()].map(([k, st]) => {
      const [resourceId, blockNo] = k.split('#');
      return { resourceId: resourceId!, blockNo: Number(blockNo), ...st };
    });
    return {
      sessionId: this.sessionId,
      flipCooldownMs: this.flipCooldownMs,
      seq: this.seq,
      tradeSeq: this.tradeSeq,
      closed: this.closed,
      resources: [...this.resources.values()],
      state: states,
      orders: [...this.orders.values()],
      direction: [...this.direction.entries()].map(([k, bucket]) => {
        const [teamId, blockNo] = k.split('#');
        return { teamId: teamId!, blockNo: Number(blockNo), bucket };
      }),
      cooldown: [...this.cooldownUntilMs.entries()].map(([k, untilMs]) => {
        const [teamId, blockNo] = k.split('#');
        return { teamId: teamId!, blockNo: Number(blockNo), untilMs };
      }),
      trades: [...this.tradeLog],
    };
  }

  /** 从快照恢复盘口（不再重新撮合，直接还原账本与在簿订单） */
  static fromSnapshot(snap: RollingMarketSnapshot): RollingMarket {
    const m = new RollingMarket({
      sessionId: snap.sessionId,
      resources: snap.resources,
      publishedPosition: () => 0,
      flipCooldownSec: snap.flipCooldownMs / 1000,
    });
    m.state.clear();
    for (const { resourceId, blockNo, ...st } of snap.state) {
      m.state.set(key(resourceId, blockNo), { ...st });
    }
    m.orders.clear();
    // 按受理序号恢复，保证同价位 FIFO 与时间优先
    for (const o of [...snap.orders].sort((a, b) => a.seq - b.seq)) {
      m.orders.set(o.id, o);
      if (o.status === 'OPEN' || o.status === 'PARTIAL') m.mustBook(o.blockNo).insert(o);
    }
    m.direction.clear();
    for (const d of snap.direction) m.direction.set(key(d.teamId, d.blockNo), d.bucket);
    m.cooldownUntilMs.clear();
    for (const c of snap.cooldown) m.cooldownUntilMs.set(key(c.teamId, c.blockNo), c.untilMs);
    m.tradeLog.length = 0;
    m.tradeLog.push(...snap.trades);
    m.seq = snap.seq;
    m.tradeSeq = snap.tradeSeq;
    m.closed = snap.closed;
    return m;
  }

  /** 已成交明细（某资源、某标的方向净额） */
  filledMwh(resourceId: string, blockNo: number): { forward: number; reverse: number } {
    const s = this.mustState(resourceId, blockNo);
    return { forward: s.filledForward, reverse: s.filledReverse };
  }

  // ───────────────────────────── 命令 ─────────────────────────────

  submit(cmd: SubmitOrderCmd): SubmitResult {
    this.assertOpen(cmd.blockNo);
    const res = this.mustResource(cmd.resourceId);
    const st = this.mustState(cmd.resourceId, cmd.blockNo);
    const book = this.mustBook(cmd.blockNo);

    const direction = this.directionOf(res.teamId, cmd.blockNo);
    const side = sideOfDirection(direction, res.kind);
    const bucket: Bucket = direction;

    const violations: RuleViolation[] = [];
    if (cmd.expectedSide && cmd.expectedSide !== side) {
      violations.push({
        code: 'SIDE_MISMATCH',
        message: `当前方向为 ${side === 'BUY' ? '买入' : '卖出'}，与提交方向 ${cmd.expectedSide} 不一致`,
        resourceId: cmd.resourceId,
      });
    }
    if (!Number.isInteger(cmd.qty) || cmd.qty < ROLLING.minOrderQtyMwh) {
      violations.push({
        code: 'QTY_MIN',
        message: `单笔电量须 ≥ ${ROLLING.minOrderQtyMwh} MWh 且为整数（步长 ${ROLLING.qtyStepMwh}）`,
        resourceId: cmd.resourceId,
      });
    }
    if (!Number.isInteger(cmd.priceX10) || cmd.priceX10 < ROLLING.priceMinX10 || cmd.priceX10 > ROLLING.priceMaxX10) {
      violations.push({
        code: 'PRICE_RANGE',
        message: `价格须在 ${ROLLING.priceMinX10 / 10}~${ROLLING.priceMaxX10 / 10} 元/MWh，步长 0.1`,
        resourceId: cmd.resourceId,
      });
    }
    const q = this.quota(cmd.resourceId, cmd.blockNo);
    const maxAllowed = bucket === 'FORWARD' ? q.maxForwardOrderMwh : q.maxReverseOrderMwh;
    if (Number.isInteger(cmd.qty) && cmd.qty > maxAllowed) {
      violations.push({
        code: 'QUOTA_EXCEEDED',
        message: `下单 ${cmd.qty} MWh 超过当前最多可报 ${maxAllowed} MWh`,
        resourceId: cmd.resourceId,
        maxAllowed,
      });
    }
    if (violations.length > 0) throw new RuleError(violations);

    this.seq += 1;
    const order: BookOrder = {
      id: cmd.orderId ?? `${this.sessionId}-B${cmd.blockNo}-${this.seq}`,
      seq: this.seq,
      blockNo: cmd.blockNo,
      resourceId: res.resourceId,
      teamId: res.teamId,
      kind: res.kind,
      side,
      priceX10: cmd.priceX10,
      qty: cmd.qty,
      filled: 0,
      status: 'OPEN',
      bucket,
      createdAtMs: cmd.nowMs,
    };
    this.orders.set(order.id, order);
    this.reserve(st, bucket, +cmd.qty);

    const events: RollingEvent[] = [{ type: 'ORDER_ACCEPTED', order }];
    const trades = this.match(order, book, st, events);

    if (order.filled < order.qty) {
      book.insert(order);
    }
    return { order, trades, events };
  }

  /** 撤单：只允许撤未成交部分，释放对应额度 */
  cancel(orderId: string, nowMs = 0): RollingEvent[] {
    const order = this.orders.get(orderId);
    if (!order) throw new RuleError([{ code: 'ORDER_NOT_FOUND', message: `订单 ${orderId} 不存在` }]);
    if (order.status !== 'OPEN' && order.status !== 'PARTIAL') {
      throw new RuleError([{ code: 'ORDER_NOT_CANCELLABLE', message: `订单 ${orderId} 当前状态 ${order.status}，不可撤销` }]);
    }
    void nowMs;
    return this.removeFromBook(order, 'USER');
  }

  /**
   * 换向（队级、按标的）：
   * 1) 撤销本队在该标的的全部挂单（含部分成交单的剩余量）并释放额度；
   * 2) 已成交部分保留；
   * 3) 方向取反，写入冷却截止时间。
   */
  flipDirection(teamId: string, blockNo: number, nowMs: number): RollingEvent[] {
    this.assertOpen(blockNo);
    const k = key(teamId, blockNo);
    const remain = this.flipCooldownRemainingSec(teamId, blockNo, nowMs);
    if (remain > 0) {
      throw new RuleError([
        { code: 'DIRECTION_LOCKED', message: `换向冷却中，剩余 ${remain} 秒` },
      ]);
    }

    const events: RollingEvent[] = [];
    const cancelled: string[] = [];
    for (const o of this.restingOrders({ teamId, blockNo })) {
      events.push(...this.removeFromBook(o, 'FLIP'));
      cancelled.push(o.id);
    }

    const next: Bucket = this.directionOf(teamId, blockNo) === 'FORWARD' ? 'REVERSE' : 'FORWARD';
    this.direction.set(k, next);
    if (this.flipCooldownMs > 0) this.cooldownUntilMs.set(k, nowMs + this.flipCooldownMs);
    events.push({ type: 'DIRECTION_FLIPPED', teamId, blockNo, direction: next, cancelledOrderIds: cancelled });
    return events;
  }

  /** 收盘：所有未成交挂单失效并释放额度 */
  close(): RollingEvent[] {
    const events: RollingEvent[] = [];
    for (const o of this.restingOrders()) events.push(...this.removeFromBook(o, 'EXPIRE'));
    this.closed = true;
    return events;
  }

  // ───────────────────────────── 内部 ─────────────────────────────

  private match(taker: BookOrder, book: OrderBook, st: ResourceBlockState, events: RollingEvent[]): RollingTrade[] {
    const trades: RollingTrade[] = [];
    while (taker.filled < taker.qty) {
      const maker = book.bestOpposite(taker.side);
      if (!maker) break;
      const crosses = taker.side === 'BUY' ? taker.priceX10 >= maker.priceX10 : taker.priceX10 <= maker.priceX10;
      if (!crosses) break;

      const q = Math.min(taker.qty - taker.filled, maker.qty - maker.filled);
      if (q <= 0) break;

      // ★ 在簿价成交：被动方价格
      const priceC = clearPriceC(maker.priceX10, maker.priceX10);
      this.tradeSeq += 1;
      const trade: RollingTrade = {
        id: `${this.sessionId}-T${this.tradeSeq}`,
        seq: this.tradeSeq,
        blockNo: taker.blockNo,
        buyOrderId: taker.side === 'BUY' ? taker.id : maker.id,
        sellOrderId: taker.side === 'BUY' ? maker.id : taker.id,
        buyResourceId: taker.side === 'BUY' ? taker.resourceId : maker.resourceId,
        sellResourceId: taker.side === 'BUY' ? maker.resourceId : taker.resourceId,
        qty: q,
        priceC,
        takerSide: taker.side,
        atMs: taker.createdAtMs,
      };
      trades.push(trade);
      this.tradeLog.push(trade);
      events.push({ type: 'FILL', trade });

      // 被动方
      book.consume(maker, q);
      this.convertReserve(this.mustState(maker.resourceId, maker.blockNo), maker.bucket, q);
      if (maker.status === 'FILLED') events.push({ type: 'ORDER_FILLED', orderId: maker.id });

      // 主动方
      taker.filled += q;
      taker.status = taker.filled >= taker.qty ? 'FILLED' : 'PARTIAL';
      this.convertReserve(st, taker.bucket, q);
      if (taker.status === 'FILLED') events.push({ type: 'ORDER_FILLED', orderId: taker.id });
      else events.push({ type: 'ORDER_PARTIAL', orderId: taker.id, filled: taker.filled, remaining: taker.qty - taker.filled });
    }
    return trades;
  }

  private removeFromBook(order: BookOrder, reason: 'USER' | 'FLIP' | 'EXPIRE'): RollingEvent[] {
    const book = this.mustBook(order.blockNo);
    book.remove(order);
    const remaining = order.qty - order.filled;
    const st = this.mustState(order.resourceId, order.blockNo);
    order.status = reason === 'EXPIRE' ? 'EXPIRED' : 'CANCELLED';
    this.reserve(st, order.bucket, -remaining);
    return [{ type: 'ORDER_CANCELLED', orderId: order.id, releasedQty: remaining, reason }];
  }

  private reserve(st: ResourceBlockState, bucket: Bucket, qty: number): void {
    if (bucket === 'FORWARD') st.restingForward += qty;
    else st.restingReverse += qty;
  }

  /** 挂单冻结量转为已成交量 */
  private convertReserve(st: ResourceBlockState, bucket: Bucket, qty: number): void {
    if (bucket === 'FORWARD') {
      st.restingForward -= qty;
      st.filledForward += qty;
    } else {
      st.restingReverse -= qty;
      st.filledReverse += qty;
    }
  }

  private mustResource(resourceId: string): RollingResource {
    const r = this.resources.get(resourceId);
    if (!r) throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: `未知资源 ${resourceId}`, resourceId }]);
    return r;
  }

  private mustState(resourceId: string, blockNo: number): ResourceBlockState {
    const s = this.state.get(key(resourceId, blockNo));
    if (!s) {
      if (!this.resources.has(resourceId)) this.mustResource(resourceId);
      throw new RuleError([{ code: 'BLOCK_INVALID', message: `标的 ${blockNo} 不合法（0~5）`, resourceId }]);
    }
    return s;
  }

  private mustBook(blockNo: number): OrderBook {
    const b = this.books.get(blockNo);
    if (!b) throw new RuleError([{ code: 'BLOCK_INVALID', message: `标的 ${blockNo} 不合法（0~5）` }]);
    return b;
  }

  private assertOpen(blockNo: number): void {
    if (this.closed) throw new RuleError([{ code: 'SESSION_NOT_OPEN', message: '本场已收盘' }]);
    this.mustBook(blockNo);
  }
}
