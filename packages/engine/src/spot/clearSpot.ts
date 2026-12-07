import { RESERVE } from '../config/params.js';
import { DEFAULT_PTDF, dcFlows } from '../network/ptdf.js';
import { coalInjectionBounds, resolvePrices, type CoalBounds } from './network.js';
import { buildNodeStack, dispatchStack, marginalPriceX10, stackCostYuan, type NodeStack } from './stack.js';
import type { GenBid, SpotClearingResult, SpotIntervalResult, SpotUnit } from './types.js';

const INTERVALS = 96;

export interface Commitment {
  /** [unitId][interval] */
  on: Record<string, boolean[]>;
  startups: Record<string, number>;
  infeasibleHours: number[];
}

export interface SpotOptions {
  /** 是否启用直流网络（默认启用；关闭则退化为全系统统一价） */
  network?: boolean;
  reserveUpMw?: number;
  reserveDownMw?: number;
}

/**
 * 机组组合（启发式，按小时决策）。
 *
 * 目标与真实 SCUC 一致：满足「负荷 + 正备用」的开机容量、可压到「负荷 − 负备用」的最小技术出力，
 * 同时遵守最小开停机时间与启动费用。本实现用「按报价便宜优先开、按报价贵优先停」的贪心，
 * 对本案 60 台同质机组的市场足够稳定，且完全确定性可复现。
 *
 * 初始状态：煤机开机（已连续 360min），燃机停机（已连续 120min）。
 */
export function buildCommitment(
  units: readonly SpotUnit[],
  bids: readonly GenBid[],
  loadMw: readonly number[],
  opts: SpotOptions = {},
): Commitment {
  const reserveUp = opts.reserveUpMw ?? RESERVE.upMw;
  const reserveDown = opts.reserveDownMw ?? RESERVE.downMw;
  const firstPrice = new Map(
    bids.map((b) => [b.unitId, b.segments[0]?.priceX10 ?? 8_000] as const),
  );
  const lastPrice = new Map(bids.map((b) => [b.unitId, b.segments.at(-1)?.priceX10 ?? 0] as const));

  const on = units.map((u) => u.initialOn);
  /** 上次状态切换发生在第几小时（-100 表示交付日前就已确定） */
  const lastChangeHour = units.map(() => -100);
  const onByInterval: Record<string, boolean[]> = {};
  for (const u of units) onByInterval[u.unitId] = new Array<boolean>(INTERVALS).fill(false);

  const infeasibleHours: number[] = [];

  for (let h = 0; h < 24; h++) {
    const idxs = [h * 4, h * 4 + 1, h * 4 + 2, h * 4 + 3];
    const loadMax = Math.max(...idxs.map((i) => loadMw[i] ?? 0));
    const loadMin = Math.min(...idxs.map((i) => loadMw[i] ?? 0));
    const needMax = loadMax + reserveUp;
    const allowMin = loadMin - reserveDown;

    // 0) 网络约束：煤机可送出功率受线路限额限制，缺口必须由其他节点（节点 1 燃气）承担
    const coalHi = Math.min(loadMax, coalInjectionBounds(loadMax).hiMw);
    const needNonCoal = Math.max(0, loadMax - coalHi);

    for (let guard = 0; guard < 200; guard++) {
      const nonCoalCap = units.reduce((s, u, i) => s + (on[i] && u.node !== 2 ? u.maxMw : 0), 0);
      if (nonCoalCap >= needNonCoal) break;
      let pick = -1;
      for (let i = 0; i < units.length; i++) {
        if (on[i] || units[i]!.node === 2) continue;
        if (h - lastChangeHour[i]! < units[i]!.minDownIntervals / 4) continue;
        if (pick < 0 || firstPrice.get(units[i]!.unitId)! < firstPrice.get(units[pick]!.unitId)!) pick = i;
      }
      if (pick < 0) break;
      on[pick] = true;
      lastChangeHour[pick] = h;
    }

    // 1) 开容量不足 → 按「首个报价段」从便宜到贵开机组（燃煤优先于燃气由报价自然体现）
    for (let guard = 0; guard < 200; guard++) {
      const capMax = units.reduce((s, u, i) => s + (on[i] ? u.maxMw : 0), 0);
      if (capMax >= needMax) break;
      let pick = -1;
      for (let i = 0; i < units.length; i++) {
        if (on[i]) continue;
        if (h - lastChangeHour[i]! < units[i]!.minDownIntervals / 4) continue;
        if (pick < 0 || firstPrice.get(units[i]!.unitId)! < firstPrice.get(units[pick]!.unitId)!) pick = i;
      }
      if (pick < 0) {
        infeasibleHours.push(h);
        break;
      }
      on[pick] = true;
      lastChangeHour[pick] = h;
    }

    // 2) 最小出力过高（压不下去，负备用不足）→ 按「末段报价」从贵到便宜停机组
    for (let guard = 0; guard < 200; guard++) {
      const minCap = units.reduce((s, u, i) => s + (on[i] ? u.minMw : 0), 0);
      if (minCap <= allowMin) break;
      let pick = -1;
      for (let i = 0; i < units.length; i++) {
        if (!on[i]) continue;
        if (h - lastChangeHour[i]! < units[i]!.minUpIntervals / 4) continue;
        if (units.length - 1 === i && units.filter((_, j) => on[j]).length <= 1) continue;
        if (pick < 0 || lastPrice.get(units[i]!.unitId)! > lastPrice.get(units[pick]!.unitId)!) pick = i;
      }
      if (pick < 0) break;
      on[pick] = false;
      lastChangeHour[pick] = h;
    }

    for (let ui = 0; ui < units.length; ui++) {
      for (const i of idxs) onByInterval[units[ui]!.unitId]![i] = on[ui]!;
    }
  }

  const startups: Record<string, number> = {};
  for (const u of units) {
    const mask = onByInterval[u.unitId]!;
    let count = 0;
    let prev = u.initialOn;
    for (const cur of mask) {
      if (!prev && cur) count += 1;
      prev = cur;
    }
    startups[u.unitId] = count;
  }
  return { on: onByInterval, startups, infeasibleHours };
}

interface SplitResult {
  coalMw: number;
  gasMw: number;
  costYuan: number;
  coalInterior: boolean;
}

/**
 * 1 维最优分配：给定总负荷 D，在「煤机总出力 P2」上最小化
 *   C_coal(P2) + C_gas(D − P2)
 * 定义域同时受机组容量与线路限额约束。目标函数是凸的分段线性函数，
 * 因此在「所有斜率断点 + 区间端点」上取最小即得精确解。
 */
export function optimizeSplit(
  loadMw: number,
  coal: NodeStack,
  gas: NodeStack,
  bounds: CoalBounds | null,
): SplitResult | null {
  const loRaw = Math.max(coal.minMw, loadMw - gas.maxMw);
  const hiRaw = Math.min(coal.maxMw, loadMw - gas.minMw);
  const lo = Math.max(loRaw, bounds?.loMw ?? -Infinity);
  const hi = Math.min(hiRaw, bounds?.hiMw ?? Infinity);
  if (lo > hi + 1e-6) return null;

  const candidates = new Set<number>([lo, hi]);
  let acc = coal.minMw;
  for (const b of coal.blocks) {
    acc += b.mw;
    if (acc > lo && acc < hi) candidates.add(acc);
  }
  acc = gas.minMw;
  for (const b of gas.blocks) {
    acc += b.mw;
    const p2 = loadMw - acc; // 燃气边际变化点对应的煤机出力
    if (p2 > lo && p2 < hi) candidates.add(p2);
  }

  let best: SplitResult | null = null;
  for (const p2 of candidates) {
    const p1 = loadMw - p2;
    const cost = stackCostYuan(coal, p2) + stackCostYuan(gas, p1);
    if (!best || cost < best.costYuan - 1e-9) {
      best = { coalMw: p2, gasMw: p1, costYuan: cost, coalInterior: p2 > loRaw && p2 < hiRaw };
    }
  }
  return best;
}

function clearIntervals(
  units: readonly SpotUnit[],
  bids: readonly GenBid[],
  commitment: Commitment,
  loadMw: readonly number[],
  opts: SpotOptions,
): { intervals: SpotIntervalResult[]; maxFlowMw: Record<string, number> } {
  const useNetwork = opts.network ?? true;
  const fallback = 8_000;
  const intervals: SpotIntervalResult[] = [];
  const maxFlowMw: Record<string, number> = { L12: 0, L23: 0, L13: 0 };

  for (let i = 0; i < INTERVALS; i++) {
    const committed = new Set(units.filter((u) => commitment.on[u.unitId]?.[i]).map((u) => u.unitId));
    const coal = buildNodeStack(bids.filter((b) => b.node === 2), committed, 2, fallback);
    const gas = buildNodeStack(bids.filter((b) => b.node === 1), committed, 1, fallback);
    const D = loadMw[i] ?? 0;
    const bounds = useNetwork ? coalInjectionBounds(D) : null;

    const split =
      optimizeSplit(D, coal, gas, bounds) ??
      // 不可行：退化为「煤机尽量多、燃气补足」，仍给出价格以便账单可算
      { coalMw: Math.min(coal.maxMw, D), gasMw: Math.max(0, D - Math.min(coal.maxMw, D)), costYuan: 0, coalInterior: false };

    const coalOut = dispatchStack(coal, split.coalMw);
    const gasOut = dispatchStack(gas, split.gasMw);
    const output: Record<string, number> = {};
    for (const u of units) {
      output[u.unitId] = commitment.on[u.unitId]?.[i] ? (coalOut.get(u.unitId) ?? gasOut.get(u.unitId) ?? 0) : 0;
    }

    const mcc = marginalPriceX10(coal, split.coalMw);
    const mcg = marginalPriceX10(gas, split.gasMw);
    const noGas = gas.units.length === 0;
    const noCoal = coal.units.length === 0;

    // 参考节点（节点 1）的边际价：有燃气开机组时取燃气边际价，否则退化为煤机边际价
    const lambda = noGas ? mcc : mcg;
    // 无阻塞时的系统边际价：看哪一侧顶到容量边界
    const coalAtMax = split.coalMw >= coal.maxMw - 1e-9;
    const gasAtMax = split.gasMw >= gas.maxMw - 1e-9;
    const sysPrice = noCoal ? mcg : coalAtMax && !gasAtMax ? mcg : mcc;

    const prices = resolvePrices(
      D,
      split.coalMw,
      split.gasMw,
      mcc,
      lambda,
      sysPrice,
      useNetwork && !noGas && split.coalMw > coal.minMw + 1e-6,
    );

    if (useNetwork) {
      const flows = dcFlows(DEFAULT_PTDF, new Map([[1, split.gasMw], [2, split.coalMw], [3, -D]]));
      for (const [lineId, flow] of flows) maxFlowMw[lineId] = Math.max(maxFlowMw[lineId] ?? 0, Math.abs(flow));
    }

    intervals.push({
      index: i,
      loadMw: D,
      outputMw: output,
      nodePriceC: prices.nodePriceC,
      uniformPriceC: prices.uniformPriceC,
      totalCostYuan: stackCostYuan(coal, split.coalMw) + stackCostYuan(gas, split.gasMw),
      congested: prices.congested,
      ...(prices.binding ? { binding: prices.binding } : {}),
    });
  }
  return { intervals, maxFlowMw };
}

export function clearSpot(
  units: readonly SpotUnit[],
  bids: readonly GenBid[],
  loadMw: readonly number[],
  opts: SpotOptions & { commitment?: Commitment } = {},
): SpotClearingResult {
  const commitment = opts.commitment ?? buildCommitment(units, bids, loadMw, opts);
  const { intervals, maxFlowMw } = clearIntervals(units, bids, commitment, loadMw, opts);

  let reserveUpOk = true;
  let reserveDownOk = true;
  let rampOk = true;
  const infeasibleIntervals: number[] = [];

  let prev = new Map<string, number>(units.map((u) => [u.unitId, u.initialMw]));
  for (const iv of intervals) {
    let up = 0;
    let down = 0;
    for (const u of units) {
      const p = iv.outputMw[u.unitId] ?? 0;
      if (!(commitment.on[u.unitId]?.[iv.index] ?? false)) {
        prev.set(u.unitId, 0);
        continue;
      }
      up += Math.min(RESERVE.unitUpCapMw, Math.max(0, u.maxMw - p));
      down += Math.min(RESERVE.unitDownCapMw, Math.max(0, p - u.minMw));
      // 交付日首点没有「前一时段」，其初始出力由赛前状态给定，不参与爬坡校验
      if (iv.index > 0) {
        const delta = p - (prev.get(u.unitId) ?? 0);
        if (delta > u.rampUpMwPerInterval + 1e-6 || -delta > u.rampDownMwPerInterval + 1e-6) rampOk = false;
      }
      prev.set(u.unitId, p);
    }
    if (up < RESERVE.upMw) reserveUpOk = false;
    if (down < RESERVE.downMw) reserveDownOk = false;
    if (iv.congested && iv.nodePriceC[1] === (iv.nodePriceC[1] ?? 0)) {
      // 占位：价格恒等时不做额外判断
    }
  }

  // 负荷无法被已开机容量覆盖的时段
  for (const iv of intervals) {
    const cap = units.reduce((s, u) => s + (commitment.on[u.unitId]?.[iv.index] ? u.maxMw : 0), 0);
    if (cap < iv.loadMw - 1e-6) infeasibleIntervals.push(iv.index);
  }
  for (const h of commitment.infeasibleHours) infeasibleIntervals.push(h * 4);

  return {
    mode: (opts.network ?? true) ? 'NETWORK' : 'STACK',
    intervals,
    commitment: commitment.on,
    startups: commitment.startups,
    checks: { reserveUpOk, reserveDownOk, rampOk, infeasibleIntervals, maxFlowMw },
  };
}
