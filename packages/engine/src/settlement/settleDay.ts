import { MWH, divRoundHalfAwayFromZero, type QtyU } from '../common/fixed.js';
import { SETTLEMENT, UNIT_TECH, type ResourceKind } from '../config/params.js';
import { fuelCostYuan } from '../cost/fuel.js';
import { allocateProportional, moneyFromMicroPrice, moneyFromPriceC, mulDivRound, yuanPerMwhToMicroCents } from './money.js';
import type {
  BillCategory,
  BillItem,
  ContractLot,
  IntervalBill,
  ResourceBill,
  ResourceSettlementInput,
  SettlementPools,
  SettlementResult,
  BenchmarkPrices,
} from './types.js';

const INTERVALS = 96;
const COAL = 'COAL' as const;
const isGen = (k: ResourceKind) => k !== 'LOAD';

interface Derived {
  r: ResourceSettlementInput;
  /** 顺向方向在本资源上的符号：发电卖出为 +1，负荷买入为 +1（统一成「自然正」） */
  kindSign: 1n | -1n;
  netU: number[]; // 净合同电量（自然正）
  contract: bigint[]; // 原价合同电费（正=应收）
  nodeSpread: bigint[];
  daDev: bigint[];
  rtDev: bigint[];
  rtDayU: number;
  daDayU: number;
  netDayU: number;
  /** 现货比较价（元/MWh） */
  spotYuan: number;
  coalKDirect: bigint[];
  coalKAlloc: bigint[];
}

/**
 * 按日结算（指南三（五））。纯函数：只依赖输入快照与参数。
 *
 * 时段口径：一切以 15min 基础点计算后汇总；金额全程 bigint 分。
 * 科目：原价合同电费 / 节点价差 / 日前偏差 / 实时偏差
 *      + 煤机 k 机制（直接 + 剩余分摊）
 *      + 三项收益回收（形成资金池后 50/50 返还煤机与负荷）
 *      + 启动补偿（由售电商按实时日电量分摊）
 *      + 结构性偏差（k 机制净收付）与量价不平衡（基础电能量收支差额），各按 50/50 分摊
 */
export function settleDay(resources: readonly ResourceSettlementInput[]): SettlementResult {
  const derived = resources.map((r) => derive(r));

  applyCoalMechanism(derived);

  // ── 基准价（市场级，毛成交量加权） ──
  const coalBench = grossWeightedPrice(resources.filter((r) => r.kind === COAL));
  const loadBench = grossWeightedPrice(resources.filter((r) => r.kind === 'LOAD'));

  // ── 三项收益回收（按日 / 逐点） ──
  const genRecycle = new Map<string, bigint>();
  const loadRecycle = new Map<string, bigint>();
  const loadDaRecycle = new Map<string, bigint>();
  for (const d of derived) {
    if (d.r.kind === COAL) genRecycle.set(d.r.resourceId, genMidtermCharge(d, coalBench));
    if (d.r.kind === 'LOAD') {
      loadRecycle.set(d.r.resourceId, loadMidtermCharge(d, loadBench));
      loadDaRecycle.set(d.r.resourceId, loadDaDeviationCharge(d));
    }
  }

  const pools: SettlementPools = {
    coalKDirectCents: 0n,
    coalKAllocCents: 0n,
    genMidtermRecycleCents: sumAbs(genRecycle),
    loadMidtermRecycleCents: sumAbs(loadRecycle),
    loadDaDeviationRecycleCents: sumAbs(loadDaRecycle),
    startupCompensationCents: 0n,
    structuralDeviationCents: 0n,
    volumePriceImbalanceCents: 0n,
  };

  // ── 基础电能量池（合同 + 节点价差 + 日前/实时偏差） ──
  let baseResidual = 0n;
  for (const d of derived) {
    baseResidual += sumOf(d.contract) + sumOf(d.nodeSpread) + sumOf(d.daDev) + sumOf(d.rtDev);
  }
  pools.volumePriceImbalanceCents = baseResidual;

  // ── k 机制池 ──
  let kResidual = 0n;
  for (const d of derived) {
    for (let i = 0; i < INTERVALS; i++) {
      kResidual += -d.coalKDirect[i]! - d.coalKAlloc[i]!;
      pools.coalKDirectCents += d.coalKDirect[i]!;
      pools.coalKAllocCents += d.coalKAlloc[i]!;
    }
  }
  pools.structuralDeviationCents = kResidual;

  // ── 启动补偿池 ──
  // 补偿由售电商按实时日电量分摊；当日无负荷资源则无资金来源（比赛中恒有 30 个负荷），
  // 此时不计补偿以保持账本闭环。
  const loadWeightsRaw = derived.filter((d) => d.r.kind === 'LOAD');
  const startupComp = new Map<string, bigint>();
  for (const d of derived) {
    if (loadWeightsRaw.length === 0) break;
    if (!isGen(d.r.kind) || d.r.startupCount <= 0) continue;
    const cents = BigInt(Math.round(UNIT_TECH[d.r.kind as 'COAL' | 'GAS'].startupCostYuan * 100)) * BigInt(d.r.startupCount);
    startupComp.set(d.r.resourceId, cents);
    pools.startupCompensationCents += cents;
  }

  // ── 分摊权重（实时日电量） ──
  const genWeights = derived.filter((d) => isGen(d.r.kind)).map((d) => ({ id: d.r.resourceId, w: BigInt(d.rtDayU) }));
  const loadWeights = derived.filter((d) => d.r.kind === 'LOAD').map((d) => ({ id: d.r.resourceId, w: BigInt(d.rtDayU) }));
  const coalWeights = derived.filter((d) => d.r.kind === COAL).map((d) => ({ id: d.r.resourceId, w: BigInt(d.rtDayU) }));

  const baseSides = splitResidual(baseResidual, genWeights, loadWeights);
  const kSides = splitResidual(kResidual, genWeights, loadWeights);
  const compShareLoad = allocateProportional(-pools.startupCompensationCents, loadWeights);

  // 三个回收池各自：50% 返还煤机（按实时日电量）、50% 返还负荷
  const recycleReturn = new Map<string, bigint>();
  for (const pool of [pools.genMidtermRecycleCents, pools.loadMidtermRecycleCents, pools.loadDaDeviationRecycleCents]) {
    // 某一侧当日无资源时，该侧 50% 并入另一侧，保证资金池不凭空消失
    const toCoal =
      coalWeights.length === 0 ? 0n : loadWeights.length === 0 ? pool : divRoundHalfAwayFromZero(pool, 2n);
    const toLoad = pool - toCoal;
    for (const [id, v] of allocateProportional(toCoal, coalWeights)) addTo(recycleReturn, id, v);
    for (const [id, v] of allocateProportional(toLoad, loadWeights)) addTo(recycleReturn, id, v);
  }

  // ── 组装账单 ──
  const bills = derived.map((d) =>
    buildBill(d, {
      genRecycle,
      loadRecycle,
      loadDaRecycle,
      recycleReturn,
      startupComp,
      baseShare: isGen(d.r.kind) ? baseSides.gen : baseSides.load,
      kShare: isGen(d.r.kind) ? kSides.gen : kSides.load,
      compShareLoad,
    }),
  );

  let marketBalance = 0n;
  for (const b of bills) marketBalance += b.totals.marketNetCents;

  const benchmarks: BenchmarkPrices = {
    coalYuanPerMwh: coalBench,
    loadYuanPerMwh: loadBench,
  };

  return {
    bills,
    pools,
    benchmarks,
    checks: { marketBalanceCents: marketBalance, balanced: marketBalance === 0n },
  };
}

// ───────────────────────────── 推导 ─────────────────────────────

function derive(r: ResourceSettlementInput): Derived {
  const kindSign: 1n | -1n = isGen(r.kind) ? 1n : -1n;
  const netU = new Array<number>(INTERVALS).fill(0);
  const contract = new Array<bigint>(INTERVALS).fill(0n);
  const nodeSpread = new Array<bigint>(INTERVALS).fill(0n);
  const daDev = new Array<bigint>(INTERVALS).fill(0n);
  const rtDev = new Array<bigint>(INTERVALS).fill(0n);
  const coalKDirect = new Array<bigint>(INTERVALS).fill(0n);
  const coalKAlloc = new Array<bigint>(INTERVALS).fill(0n);

  for (const lot of r.contracts) assertLot(lot);

  for (let i = 0; i < INTERVALS; i++) {
    let net = 0;
    for (const lot of r.contracts) {
      if (lot.interval !== i) continue;
      net += lot.qtyU * lot.naturalSign;
      contract[i]! += moneyFromPriceC(lot.qtyU, lot.priceC) * BigInt(lot.naturalSign) * kindSign;
    }
    netU[i] = net;

    if (isGen(r.kind)) {
      nodeSpread[i] = moneyFromPriceC(net, r.daNodePriceC[i]! - r.daUniformPriceC[i]!);
      daDev[i] = moneyFromPriceC(r.daU[i]! - net, r.daNodePriceC[i]!);
      rtDev[i] = moneyFromPriceC(r.rtU[i]! - r.daU[i]!, r.rtNodePriceC[i]!);
    } else {
      // 售电商的偏差项是「支出」：账面按应收为正记账，故取反（kindSign = −1）
      daDev[i] = -moneyFromPriceC(r.daU[i]! - net, r.daUniformPriceC[i]!);
      rtDev[i] = -moneyFromPriceC(r.rtU[i]! - r.daU[i]!, r.rtUniformPriceC[i]!);
    }
  }

  const rtDayU = r.rtU.reduce((s, x) => s + x, 0);
  const daDayU = r.daU.reduce((s, x) => s + x, 0);
  const netDayU = netU.reduce((s, x) => s + x, 0);

  return {
    r,
    kindSign,
    netU,
    contract,
    nodeSpread,
    daDev,
    rtDev,
    rtDayU,
    daDayU,
    netDayU,
    spotYuan: spotComparisonPrice(r),
    coalKDirect,
    coalKAlloc,
  };
}

function assertLot(lot: ContractLot): void {
  if (lot.interval < 0 || lot.interval >= INTERVALS) throw new Error(`合约时段越界：${lot.interval}`);
  if (lot.qtyU < 0) throw new Error('合约电量须为正数，方向由 naturalSign 表达');
}

/**
 * 现货比较价 = (日前全电量电费 + 实时偏差电费) / 实时日电量（元/MWh）。
 * 实时日电量为 0 时，取该资源全天日前与实时各时段电价的算术平均。
 */
export function spotComparisonPrice(r: ResourceSettlementInput): number {
  let fee = 0n;
  for (let i = 0; i < INTERVALS; i++) {
    const daPrice = isGen(r.kind) ? r.daNodePriceC[i]! : r.daUniformPriceC[i]!;
    const rtPrice = isGen(r.kind) ? r.rtNodePriceC[i]! : r.rtUniformPriceC[i]!;
    fee += moneyFromPriceC(r.daU[i]!, daPrice);
    fee += moneyFromPriceC(r.rtU[i]! - r.daU[i]!, rtPrice);
  }
  const rtDayU = r.rtU.reduce((s, x) => s + x, 0);
  if (rtDayU > 0) {
    // fee 为分；÷(rtDayU/1e6 MWh) → 分/MWh → ÷100 → 元/MWh
    return Number(fee) / (rtDayU / 1e6) / 100;
  }
  let acc = 0;
  let n = 0;
  for (let i = 0; i < INTERVALS; i++) {
    acc += (isGen(r.kind) ? r.daNodePriceC[i]! : r.daUniformPriceC[i]!) / 100;
    acc += (isGen(r.kind) ? r.rtNodePriceC[i]! : r.rtUniformPriceC[i]!) / 100;
    n += 2;
  }
  return n === 0 ? 0 : acc / n;
}

/** 煤炭类 / 负荷类中长期基准价：按该类型全部资源当日各笔正式合同的成交电量（绝对值）加权 */
function grossWeightedPrice(resources: readonly ResourceSettlementInput[]): number | null {
  let weightU = 0; // 微 MWh
  let amountCents = 0n; // 分
  for (const r of resources) {
    for (const lot of r.contracts) {
      weightU += lot.qtyU;
      amountCents += moneyFromPriceC(lot.qtyU, lot.priceC);
    }
  }
  if (weightU === 0) return null;
  return Number(amountCents) / (weightU / 1e6) / 100;
}

// ───────────────────────── 煤机 k 机制 ─────────────────────────

/**
 * 煤机 k 机制（逐 15min，仅燃煤）：
 *   Qmin认定 = 600 MW × 0.25h × 40% = 60 MWh
 *   k = min(1, max(QRT, 60) / QML)，QML = 0 时 k = 1；QML < 0 时按 0 处理（见 design.md §14）
 *   直接回收/返还 E = k × QML × (日前节点价 − 日前统一价)
 *   剩余 R = 节点价差 − E，按全部煤机的净合同电量占比分摊：A = S × QML_i/ΣQML
 */
function applyCoalMechanism(derived: Derived[]): void {
  const minU = SETTLEMENT.kMechanism.minRecognizedMwh * MWH;
  for (let i = 0; i < INTERVALS; i++) {
    const coals = derived.filter((d) => d.r.kind === COAL);
    if (coals.length === 0) continue;

    const residual: Array<{ id: string; w: bigint }> = [];
    let S = 0n;
    for (const d of coals) {
      const net = d.netU[i]!;
      const spread = d.nodeSpread[i]!;
      let e = 0n;
      if (net > 0) {
        const num = Math.max(d.r.rtU[i]!, minU);
        e = num >= net ? spread : mulDivRound(spread, BigInt(num), BigInt(net));
      } else {
        e = 0n; // net ≤ 0：k 取 0（净合同为 0 时 nodeSpread 本身即为 0）
      }
      d.coalKDirect[i] = e;
      S += spread - e;
      residual.push({ id: d.r.resourceId, w: BigInt(net) });
    }
    const share = allocateProportional(S, residual);
    for (const d of coals) d.coalKAlloc[i] = share.get(d.r.resourceId) ?? 0n;
  }
}

// ───────────────────────── 三项收益回收 ─────────────────────────

/** 发电商中长期收益回收（仅燃煤）。返回「收费额」（正 = 机组付出） */
function genMidtermCharge(d: Derived, bench: number | null): bigint {
  const cfg = SETTLEMENT.genRecycle;
  if (bench === null) return 0n;
  if (d.netDayU <= cfg.lowPositionExemptMwh * MWH) return 0n;
  const spotMicro = yuanPerMwhToMicroCents(d.spotYuan);
  const benchMicro = yuanPerMwhToMicroCents(bench);
  const rtDay = d.rtDayU;
  const lowRef = mulDivRound(BigInt(rtDay), BigInt(Math.round(cfg.lowerRatio * 100)), 100n);
  const highRef = mulDivRound(BigInt(rtDay), BigInt(Math.round(cfg.upperRatio * 100)), 100n);
  const net = BigInt(d.netDayU);

  if (net < lowRef && spotMicro > benchMicro) {
    return withMultiplier(moneyFromMicroPrice(Number(lowRef - net), spotMicro - benchMicro), cfg.multiplier);
  }
  if (net > highRef && benchMicro > spotMicro) {
    return withMultiplier(moneyFromMicroPrice(Number(net - highRef), benchMicro - spotMicro), cfg.multiplier);
  }
  return 0n;
}

/** 售电商中长期收益回收。返回「收费额」 */
function loadMidtermCharge(d: Derived, bench: number | null): bigint {
  const cfg = SETTLEMENT.loadRecycle;
  if (bench === null) return 0n;
  const spotMicro = yuanPerMwhToMicroCents(d.spotYuan);
  const benchMicro = yuanPerMwhToMicroCents(bench);
  const rtDay = d.rtDayU;
  const lowRef = mulDivRound(BigInt(rtDay), BigInt(Math.round(cfg.lowerRatio * 100)), 100n);
  const highRef = mulDivRound(BigInt(rtDay), BigInt(Math.round(cfg.upperRatio * 100)), 100n);
  const net = BigInt(d.netDayU);

  if (net < lowRef && benchMicro > spotMicro) {
    return withMultiplier(moneyFromMicroPrice(Number(lowRef - net), benchMicro - spotMicro), cfg.multiplier);
  }
  if (net > highRef && spotMicro > benchMicro) {
    return withMultiplier(moneyFromMicroPrice(Number(net - highRef), spotMicro - benchMicro), cfg.multiplier);
  }
  return 0n;
}

/** 售电商日前申报偏差收益回收（逐点，无倍率） */
function loadDaDeviationCharge(d: Derived): bigint {
  const cfg = SETTLEMENT.loadDaDeviation;
  let total = 0n;
  for (let i = 0; i < INTERVALS; i++) {
    const rt = d.r.rtU[i]!;
    const da = d.r.daU[i]!;
    const lowEdge = mulDivRound(BigInt(rt), BigInt(Math.round(cfg.lowerRatio * 100)), 100n);
    const highEdge = mulDivRound(BigInt(rt), BigInt(Math.round(cfg.upperRatio * 100)), 100n);
    const daP = d.r.daUniformPriceC[i]!;
    const rtP = d.r.rtUniformPriceC[i]!;
    if (BigInt(da) < lowEdge && daP > rtP) {
      total += moneyFromPriceC(Number(lowEdge - BigInt(da)), daP - rtP);
    } else if (BigInt(da) > highEdge && rtP > daP) {
      total += moneyFromPriceC(Number(BigInt(da) - highEdge), rtP - daP);
    }
  }
  return total;
}

function withMultiplier(amount: bigint, m: number): bigint {
  return mulDivRound(amount, BigInt(Math.round(m * 100)), 100n);
}

// ───────────────────────────── 账单组装 ─────────────────────────────

interface Allocations {
  genRecycle: Map<string, bigint>;
  loadRecycle: Map<string, bigint>;
  loadDaRecycle: Map<string, bigint>;
  recycleReturn: Map<string, bigint>;
  startupComp: Map<string, bigint>;
  baseShare: Map<string, bigint>;
  kShare: Map<string, bigint>;
  compShareLoad: Map<string, bigint>;
}

function buildBill(d: Derived, a: Allocations): ResourceBill {
  const id = d.r.resourceId;
  const items: BillItem[] = [];
  const intervalItems: IntervalBill[] = [];

  for (let i = 0; i < INTERVALS; i++) {
    intervalItems.push({
      interval: i,
      items: [
        { category: 'CONTRACT_ENERGY', amountCents: d.contract[i]! },
        { category: 'NODE_SPREAD', amountCents: d.nodeSpread[i]! },
        { category: 'DA_DEVIATION', amountCents: d.daDev[i]! },
        { category: 'RT_DEVIATION', amountCents: d.rtDev[i]! },
        ...(d.r.kind === COAL
          ? ([
              { category: 'COAL_K_DIRECT' as BillCategory, amountCents: -d.coalKDirect[i]! },
              { category: 'COAL_K_ALLOC' as BillCategory, amountCents: -d.coalKAlloc[i]! },
            ] as const)
          : []),
      ],
    });
  }

  items.push({ category: 'CONTRACT_ENERGY', amountCents: sumOf(d.contract) });
  items.push(
    d.r.kind === COAL
      ? {
          category: 'NODE_SPREAD',
          amountCents: sumOf(d.nodeSpread),
          detail: { formula: '净合同电量 ×（日前节点价 − 日前统一价）' },
        }
      : { category: 'NODE_SPREAD', amountCents: sumOf(d.nodeSpread) },
  );
  items.push({ category: 'DA_DEVIATION', amountCents: sumOf(d.daDev) });
  items.push({ category: 'RT_DEVIATION', amountCents: sumOf(d.rtDev) });

  if (d.r.kind === COAL) {
    items.push({
      category: 'COAL_K_DIRECT',
      amountCents: -sumOf(d.coalKDirect),
      detail: { note: 'k × 净合同电量 × 节点价差，正为归还市场' },
    });
    items.push({
      category: 'COAL_K_ALLOC',
      amountCents: -sumOf(d.coalKAlloc),
      detail: { note: '其余煤机剩余价差按净合同电量占比分摊/返还' },
    });
  }

  const push = (category: BillCategory, amountCents: bigint) => {
    if (amountCents !== 0n) items.push({ category, amountCents });
  };
  push('GEN_MIDTERM_RECYCLE', -(a.genRecycle.get(id) ?? 0n));
  push('LOAD_MIDTERM_RECYCLE', -(a.loadRecycle.get(id) ?? 0n));
  push('LOAD_DA_DEVIATION_RECYCLE', -(a.loadDaRecycle.get(id) ?? 0n));
  push('RECYCLE_RETURN', a.recycleReturn.get(id) ?? 0n);
  push('STARTUP_COMPENSATION', a.startupComp.get(id) ?? 0n);
  push('STARTUP_COMPENSATION_ALLOC', a.compShareLoad.get(id) ?? 0n);
  push('STRUCTURAL_DEVIATION', a.kShare.get(id) ?? 0n);
  push('VOLUME_PRICE_IMBALANCE', a.baseShare.get(id) ?? 0n);

  let receivable = 0n;
  let payable = 0n;
  for (const it of items) {
    if (it.amountCents > 0n) receivable += it.amountCents;
    else payable += -it.amountCents;
  }
  const marketNet = receivable - payable;

  // 自身经营成本
  let fuel = 0n;
  if (isGen(d.r.kind)) {
    for (let i = 0; i < INTERVALS; i++) {
      const pMw = (d.r.rtU[i]! / MWH) * 4; // 15min → 平均功率
      if (pMw <= 0) continue;
      const yuan = fuelCostYuan(d.r.kind as 'COAL' | 'GAS', pMw, 0.25);
      fuel += BigInt(Math.round(yuan * 100));
    }
  }
  const startupCost =
    isGen(d.r.kind) && d.r.startupCount > 0
      ? BigInt(Math.round(UNIT_TECH[d.r.kind as 'COAL' | 'GAS'].startupCostYuan * 100)) * BigInt(d.r.startupCount)
      : 0n;
  const ownCost = fuel + startupCost;

  const rtDayMwh = d.rtDayU / MWH;
  const isLoad = d.r.kind === 'LOAD';
  const netPurchase = isLoad ? -marketNet : null;
  const avgPrice = isLoad && rtDayMwh > 0 ? Number(-marketNet) / 100 / rtDayMwh : null;

  return {
    resourceId: id,
    teamId: d.r.teamId,
    kind: d.r.kind,
    items,
    intervalItems,
    totals: {
      receivableCents: receivable,
      payableCents: payable,
      marketNetCents: marketNet,
      fuelCostCents: fuel,
      startupCostCents: startupCost,
      ownCostCents: ownCost,
      operatingProfitCents: isLoad ? null : marketNet - ownCost,
      netPurchaseCostCents: netPurchase,
      avgPurchasePriceYuan: avgPrice,
      rtDayMwh,
    },
  };
}

// ───────────────────────────── 小工具 ─────────────────────────────

function sumAbs(m: Map<string, bigint>): bigint {
  let s = 0n;
  for (const v of m.values()) s += v;
  return s;
}

function addTo(m: Map<string, bigint>, k: string, v: bigint): void {
  m.set(k, (m.get(k) ?? 0n) + v);
}

/** 供 UI 展示的金额格式（分 → 元，两位小数） */
/**
 * 市场残差按「发电侧 50% / 售电侧 50%」返还或分摊；某一侧无资源时，
 * 该侧份额并入另一侧，保证钱不凭空消失（账本必然闭环）。
 */
function splitResidual(
  residual: bigint,
  genWeights: ReadonlyArray<{ id: string; w: bigint }>,
  loadWeights: ReadonlyArray<{ id: string; w: bigint }>,
): { gen: Map<string, bigint>; load: Map<string, bigint> } {
  const payback = -residual;
  if (genWeights.length === 0) {
    return { gen: new Map(), load: allocateProportional(payback, loadWeights) };
  }
  if (loadWeights.length === 0) {
    return { gen: allocateProportional(payback, genWeights), load: new Map() };
  }
  const toGen = divRoundHalfAwayFromZero(payback, 2n);
  const toLoad = payback - toGen;
  return {
    gen: allocateProportional(toGen, genWeights),
    load: allocateProportional(toLoad, loadWeights),
  };
}

function sumOf(arr: bigint[]): bigint {
  return arr.reduce((s, x) => s + x, 0n);
}

export function centsToYuanString(c: bigint): string {
  const neg = c < 0n;
  const abs = neg ? -c : c;
  return `${neg ? '-' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}

