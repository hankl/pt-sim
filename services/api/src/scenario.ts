/**
 * 练习场景的装配：60 个主体、机器人报价、各阶段出清与结算的一体化流水线。
 *
 * 设计原则：
 *  - 机器人报价函数式生成（seeded），同一 seed 必然同样的市场；
 *  - 全流程无 IO，server.ts 只做 HTTP 外壳，便于后续换成真实场次调度。
 */
import {
  DEFAULT_BIDS,
  MWH,
  RESOURCES,
  UNIT_TECH,
  baseContractCurve,
  buildCommitment,
  clearBaseAuction,
  clearSpot,
  marginalCostYuanPerMwh,
  mwh,
  rollingContractCurve,
  settleDay,
  systemLoadMwh,
  ROLLING,
  RollingMarket,
  type ClearingResult,
  type ContractLot,
  type Declaration,
  type GenBid,
  type ResourceSettlementInput,
  type RollingResource,
  type RollingTrade,
  type SpotClearingResult,
  type SpotUnit,
  type SettlementResult,
} from '@pt/engine';
import { BOT_ROLLING_PRICE_MAX, BOT_ROLLING_PRICE_MIN, botRollingPriceX10, botRollingQty } from './botStrategy.js';

export const TEAMS = 30;
export const INTERVALS = 96;

export const coalId = (i: number) => `煤机${i}`;
export const gasId = (i: number) => `燃机${i}`;
export const loadId = (i: number) => `负荷${i}`;

export type Role = 'GEN' | 'RET';

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clampPrice10 = (yuan: number) =>
  Math.min(8_000, Math.max(2_000, Math.round(Math.min(800, Math.max(200, yuan)) * 10)));

/** 单负荷实时电量（MWh/15min） */
export const perLoadRtMwh = systemLoadMwh().map((v) => v / TEAMS);
/** 系统实时负荷（MW） */
export const rtLoadMw = perLoadRtMwh.map((v) => (v * TEAMS) / 0.25);

export interface UnitDef {
  unit: SpotUnit;
  bid: GenBid;
}

/** 机器人日前报价：按分段边际成本 + 少量加价（比公告默认报价更贴近真实竞争） */
export function botGenBid(unitId: string, kind: 'COAL' | 'GAS', rand: () => number): GenBid {
  const ends = kind === 'COAL' ? [240, 330, 420, 510, 600] : [80, 160, 240, 320, 400];
  const segments = ends.map((e, k) => {
    const from = k === 0 ? (kind === 'COAL' ? 240 : 80) : ends[k - 1]!;
    const mid = (from + e) / 2;
    const factor = 1 + rand() * 0.1;
    return { endMw: e, priceX10: clampPrice10(marginalCostYuanPerMwh(kind, mid) * factor) };
  });
  for (let k = 1; k < segments.length; k++) {
    if (segments[k]!.priceX10 < segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10;
  }
  return { unitId, node: kind === 'COAL' ? 2 : 1, kind, segments };
}

export function buildFleet(): { units: SpotUnit[]; bids: GenBid[]; byId: Map<string, UnitDef> } {
  const byId = new Map<string, UnitDef>();
  const units: SpotUnit[] = [];
  const bids: GenBid[] = [];
  for (const [kind, prefix] of [
    ['COAL', 'coal'],
    ['GAS', 'gas'],
  ] as const) {
    const t = UNIT_TECH[kind];
    const node = kind === 'COAL' ? 2 : 1;
    for (let i = 1; i <= TEAMS; i++) {
      const unitId = kind === 'COAL' ? coalId(i) : gasId(i);
      const unit: SpotUnit = {
        unitId,
        node,
        kind,
        minMw: t.minMw,
        maxMw: t.maxMw,
        rampUpMwPerInterval: t.rampUpMwPerMin * 15,
        rampDownMwPerInterval: t.rampDownMwPerMin * 15,
        minUpIntervals: t.minUpMin / 15,
        minDownIntervals: t.minDownMin / 15,
        startupCostYuan: t.startupCostYuan,
        initialOn: kind === 'COAL',
        initialMw: kind === 'COAL' ? 240 : 0,
        initialElapsedIntervals: t.minUpMin / 15,
        compensationYuan: t.startupCostYuan,
      };
      const bid: GenBid = {
        unitId,
        node,
        kind,
        segments: DEFAULT_BIDS[kind].map((s) => ({ endMw: s.endMw, priceX10: s.priceX10 })),
      };
      units.push(unit);
      bids.push(bid);
      byId.set(unitId, { unit, bid });
      void prefix;
    }
  }
  return { units, bids, byId };
}

export interface SessionState {
  id: string;
  role: Role;
  myTeamId: string;
  myResources: string[];
  /** 基荷申报（每资源一份） */
  declarations: Map<string, Declaration>;
  /** 日前机组报价 */
  genBids: Map<string, GenBid>;
  /** 日前负荷申报（96 点 MWh） */
  loadPoints: Map<string, number[]>;
  market: RollingMarket;
  phase: 'BASE' | 'ROLLING' | 'DA' | 'DONE';
  baseResult?: ClearingResult;
  day?: DayResult;
}

export interface DayResult {
  da: SpotClearingResult;
  rt: SpotClearingResult;
  settlement: SettlementResult;
  ranking: {
    gens: Array<{ teamId: string; resourceIds: string[]; profitCents: bigint; rank: number }>;
    loads: Array<{ teamId: string; resourceIds: string[]; avgPriceYuan: number; rank: number }>;
  };
  my: {
    role: Role;
    bills: SettlementResult['bills'];
    teamProfitCents?: bigint;
    teamAvgPriceYuan?: number;
    rank?: number;
  };
}

// ─────────────────────────── 机器人报价 ───────────────────────────

export function botBaseDeclaration(resourceId: string, rand: () => number): Declaration {
  const jitter = (base: number, pct: number) => base * (1 + (rand() * 2 - 1) * pct);
  if (resourceId.startsWith('煤机')) {
    const ends = [240, 330, 420, 510, 600];
    const segments = ends.map((e, k) => {
      const from = k === 0 ? 240 : ends[k - 1]!;
      const weight = [0.9, 1.1, 1, 1, 1][k]!;
      return {
        qty: Math.round((RESOURCES.COAL.dayQuotaMwh / 5) * weight),
        priceX10: clampPrice10(marginalCostYuanPerMwh('COAL', (from + e) / 2) * jitter(1.05, 0.05)),
      };
    });
    for (let k = 1; k < segments.length; k++) if (segments[k]!.priceX10 <= segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10 + 10;
    return { resourceId, side: 'SELL', segments };
  }
  if (resourceId.startsWith('燃机')) {
    const ends = [80, 160, 240, 320, 400];
    const segments = ends.map((e, k) => {
      const from = k === 0 ? 80 : ends[k - 1]!;
      return { qty: 300, priceX10: clampPrice10(marginalCostYuanPerMwh('GAS', (from + e) / 2) * jitter(1.02, 0.04)) };
    });
    for (let k = 1; k < segments.length; k++) if (segments[k]!.priceX10 <= segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10 + 10;
    return { resourceId, side: 'SELL', segments };
  }
  const expectedSpot = 395 + rand() * 70;
  const ratios = [0.35, 0.25, 0.2, 0.12, 0.08];
  const segments = ratios.map((r, k) => ({
    qty: Math.round(11_387.3 * (0.95 + rand() * 0.15) * r),
    priceX10: clampPrice10(expectedSpot * (1.12 - k * 0.06)),
  }));
  for (let k = 1; k < segments.length; k++) if (segments[k]!.priceX10 >= segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10 - 10;
  return { resourceId, side: 'BUY', segments };
}

// ─────────────────────────── 会话创建 ───────────────────────────

export function createSession(role: Role, seed = 20261206): SessionState {
  const rand = mulberry32(seed);
  const declarations = new Map<string, Declaration>();
  for (let i = 1; i <= TEAMS; i++) {
    declarations.set(coalId(i), botBaseDeclaration(coalId(i), rand));
    declarations.set(gasId(i), botBaseDeclaration(gasId(i), rand));
    declarations.set(loadId(i), botBaseDeclaration(loadId(i), rand));
  }

  const { bids } = buildFleet();
  const genBids = new Map<string, GenBid>();
  const bidRand = mulberry32(seed + 11);
  for (const b of bids) genBids.set(b.unitId, botGenBid(b.unitId, b.kind, bidRand));

  const loadPoints = new Map<string, number[]>();
  for (let i = 1; i <= TEAMS; i++) loadPoints.set(loadId(i), perLoadRtMwh.map((v) => Math.round(v * 10) / 10));

  const myTeamId = role === 'GEN' ? 'GEN1' : 'RET1';
  const myResources = role === 'GEN' ? [coalId(1), gasId(1)] : [loadId(1)];
  // 选手自己名下机组：先给公告默认报价做起点，便于和"成本报价"对比
  for (const id of myResources) {
    const kind = id.startsWith('煤机') ? 'COAL' : id.startsWith('燃机') ? 'GAS' : null;
    if (!kind) continue;
    genBids.set(id, { unitId: id, node: kind === 'COAL' ? 2 : 1, kind, segments: DEFAULT_BIDS[kind].map((s) => ({ endMw: s.endMw, priceX10: s.priceX10 })) });
  }

  // 滚动撮合：机器人先挂单，形成一个有深度的初始盘口
  const market = new RollingMarket({
    sessionId: 'PRACTICE',
    resources: rollingResources(),
    publishedPosition: () => 0, // 基荷结果出来后由 server 侧刷新（见 refreshPublished）
    flipCooldownSec: ROLLING.flipCooldownSec,
  });
  const session: SessionState = {
    id: `S-${Date.now()}`,
    role,
    myTeamId,
    myResources,
    declarations,
    genBids,
    loadPoints,
    market,
    phase: 'BASE',
  };
  return session;
}

export function rollingResources(): RollingResource[] {
  const out: RollingResource[] = [];
  for (let i = 1; i <= TEAMS; i++) {
    out.push({ resourceId: coalId(i), teamId: `GEN${i}`, kind: 'COAL' });
    out.push({ resourceId: gasId(i), teamId: `GEN${i}`, kind: 'GAS' });
    out.push({ resourceId: loadId(i), teamId: `RET${i}`, kind: 'LOAD' });
  }
  return out;
}

/**
 * 基荷出清后重建滚动市场：把基荷净仓位作为 Q0 灌进去，
 * 再让机器人挂单（机器人的量价来自各自 base 成交量）。
 */
export function startRolling(session: SessionState, seed = 7): void {
  const rand = mulberry32(seed);
  const base = session.baseResult!;
  const fillOf = new Map(base.fills.map((f) => [f.resourceId, f.qty]));

  const market = new RollingMarket({
    sessionId: 'PRACTICE',
    resources: rollingResources(),
    publishedPosition: (resourceId, blockNo) => {
      // 基荷合约全天均分 → 单个四小时标的的已发布净仓位 = 全天成交 / 6
      const day = fillOf.get(resourceId) ?? 0;
      const perBlock = Math.round((day * 16) / INTERVALS);
      void blockNo;
      return mwh(perBlock);
    },
    flipCooldownSec: ROLLING.flipCooldownSec,
  });

  // 机器人挂单：围绕预期现货价，每个标的一单；部分发电商换向买回，形成双边盘口
  const now = Date.now();
  for (let block = 0; block < 6; block++) {
    for (let i = 1; i <= TEAMS; i++) {
      const team = `GEN${i}`;
      if (session.role === 'GEN' && session.myTeamId === team) continue;
      // 每 5 个发电商中有 1 个在午后的标的换向买回（演示换向 + 提供买盘深度）
      const flips = i % 5 === 0 && block >= 2;
      if (flips) {
        try {
          market.flipDirection(team, block, now + block * 1000 + i);
        } catch {
          /* 冷却中则跳过 */
        }
      }
      for (const unitId of [coalId(i), gasId(i)]) {
        const bucket = market.directionOf(team, block) === 'FORWARD' ? 'FORWARD' : 'REVERSE';
        const quota = market.quota(unitId, block);
        const maxAvail = bucket === 'FORWARD' ? quota.maxForwardOrderMwh : quota.maxReverseOrderMwh;
        const qty = botRollingQty(maxAvail, quota.qcapU / MWH, rand);
        if (qty <= 0) continue;
        try {
          market.submit({
            resourceId: unitId,
            blockNo: block,
            priceX10: botRollingPriceX10(BOT_ROLLING_PRICE_MIN, BOT_ROLLING_PRICE_MAX, rand),
            qty,
            nowMs: now + block * 1000 + i,
          });
        } catch {
          /* 额度不足则跳过 */
        }
      }
    }
    for (let i = 1; i <= TEAMS; i++) {
      const team = `RET${i}`;
      if (session.role === 'RET' && session.myTeamId === team) continue;
      const quota = market.quota(loadId(i), block);
      const qty = botRollingQty(quota.maxForwardOrderMwh, quota.qcapU / MWH, rand);
      if (qty <= 0) continue;
      try {
        market.submit({
          resourceId: loadId(i),
          blockNo: block,
          priceX10: botRollingPriceX10(BOT_ROLLING_PRICE_MIN, BOT_ROLLING_PRICE_MAX, rand),
          qty,
          nowMs: now + 500 + block * 1000 + i,
        });
      } catch {
        /* 忽略 */
      }
    }
  }
  session.market = market;
  session.phase = 'ROLLING';
}

// ─────────────────────────── 结算装配 ───────────────────────────

function baseLots(resourceId: string, base: ClearingResult): ContractLot[] {
  const fill = base.fills.find((f) => f.resourceId === resourceId);
  if (!fill) return [];
  const curve = baseContractCurve(mwh(fill.qty));
  const lots: ContractLot[] = [];
  for (let i = 0; i < INTERVALS; i++) {
    if (curve[i]! > 0) lots.push({ interval: i, qtyU: curve[i]!, priceC: fill.priceC, naturalSign: 1 });
  }
  return lots;
}

function rollingLots(resourceId: string, trades: RollingTrade[], kind: 'COAL' | 'GAS' | 'LOAD'): ContractLot[] {
  const lots: ContractLot[] = [];
  const naturalIsBuy = kind === 'LOAD';
  for (const tr of trades) {
    const isBuyer = tr.buyResourceId === resourceId;
    const isSeller = tr.sellResourceId === resourceId;
    if (!isBuyer && !isSeller) continue;
    const naturalSign: 1 | -1 = (naturalIsBuy && isBuyer) || (!naturalIsBuy && isSeller) ? 1 : -1;
    const curve = rollingContractCurve(mwh(tr.qty), tr.blockNo);
    for (let i = 0; i < INTERVALS; i++) {
      if (curve[i]! > 0) lots.push({ interval: i, qtyU: curve[i]!, priceC: tr.priceC, naturalSign });
    }
  }
  return lots;
}

export function runDay(session: SessionState): DayResult {
  const base = session.baseResult!;
  const { units, bids } = buildFleet();
  // 用会话里的（可能被选手改过的）机组报价覆盖
  const effectiveBids = bids.map((b) => session.genBids.get(b.unitId) ?? b);

  const daLoadMwh = new Array<number>(INTERVALS).fill(0);
  for (let i = 1; i <= TEAMS; i++) {
    const pts = session.loadPoints.get(loadId(i))!;
    for (let t = 0; t < INTERVALS; t++) daLoadMwh[t]! += pts[t]!;
  }
  const daLoadMw = daLoadMwh.map((v) => v / 0.25);

  const commitment = buildCommitment(units, effectiveBids, daLoadMw, {});
  const da = clearSpot(units, effectiveBids, daLoadMw, { commitment });
  const rt = clearSpot(units, effectiveBids, rtLoadMw, { commitment });

  const trades = session.market.trades();

  const genInputs = (kind: 'COAL' | 'GAS'): ResourceSettlementInput[] => {
    const out: ResourceSettlementInput[] = [];
    for (let i = 1; i <= TEAMS; i++) {
      const unitId = kind === 'COAL' ? coalId(i) : gasId(i);
      const unit = units.find((u) => u.unitId === unitId)!;
      out.push({
        resourceId: unitId,
        teamId: `GEN${i}`,
        kind,
        node: unit.node,
        contracts: [...baseLots(unitId, base), ...rollingLots(unitId, trades, kind)],
        daU: da.intervals.map((iv) => mwh((iv.outputMw[unitId] ?? 0) * 0.25)),
        rtU: rt.intervals.map((iv) => mwh((iv.outputMw[unitId] ?? 0) * 0.25)),
        daNodePriceC: da.intervals.map((iv) => iv.nodePriceC[unit.node] ?? 0),
        daUniformPriceC: da.intervals.map((iv) => iv.uniformPriceC),
        rtNodePriceC: rt.intervals.map((iv) => iv.nodePriceC[unit.node] ?? 0),
        rtUniformPriceC: rt.intervals.map((iv) => iv.uniformPriceC),
        startupCount: da.startups[unitId] ?? 0,
      });
    }
    return out;
  };

  const loadInputs: ResourceSettlementInput[] = [];
  for (let i = 1; i <= TEAMS; i++) {
    const id = loadId(i);
    const pts = session.loadPoints.get(id)!;
    loadInputs.push({
      resourceId: id,
      teamId: `RET${i}`,
      kind: 'LOAD',
      node: 3,
      contracts: [...baseLots(id, base), ...rollingLots(id, trades, 'LOAD')],
      daU: pts.map((v) => mwh(v)),
      rtU: perLoadRtMwh.map((v) => mwh(v)),
      daNodePriceC: da.intervals.map((iv) => iv.uniformPriceC),
      daUniformPriceC: da.intervals.map((iv) => iv.uniformPriceC),
      rtNodePriceC: rt.intervals.map((iv) => iv.uniformPriceC),
      rtUniformPriceC: rt.intervals.map((iv) => iv.uniformPriceC),
      startupCount: 0,
    });
  }

  const settlement = settleDay([...genInputs('COAL'), ...genInputs('GAS'), ...loadInputs]);

  // 排名（队级汇总）
  const genTeams = new Map<string, bigint>();
  for (const b of settlement.bills) {
    if (b.kind === 'LOAD') continue;
    genTeams.set(b.teamId, (genTeams.get(b.teamId) ?? 0n) + (b.totals.operatingProfitCents ?? 0n));
  }
  const loadTeams = new Map<string, { cost: bigint; mwh: number }>();
  for (const b of settlement.bills) {
    if (b.kind !== 'LOAD') continue;
    const cur = loadTeams.get(b.teamId) ?? { cost: 0n, mwh: 0 };
    loadTeams.set(b.teamId, { cost: cur.cost + (b.totals.netPurchaseCostCents ?? 0n), mwh: cur.mwh + b.totals.rtDayMwh });
  }

  const gens = [...genTeams.entries()]
    .map(([teamId, profitCents]) => ({
      teamId,
      resourceIds: [coalId(Number(teamId.replace('GEN', ''))), gasId(Number(teamId.replace('GEN', '')))],
      profitCents,
      rank: 0,
    }))
    .sort((a, b) => (b.profitCents > a.profitCents ? 1 : -1))
    .map((x, i) => ({ ...x, rank: i + 1 }));

  const loads = [...loadTeams.entries()]
    .map(([teamId, v]) => ({
      teamId,
      resourceIds: [loadId(Number(teamId.replace('RET', '')))],
      avgPriceYuan: v.mwh > 0 ? Number(v.cost) / 100 / v.mwh : 0,
      rank: 0,
    }))
    .sort((a, b) => a.avgPriceYuan - b.avgPriceYuan)
    .map((x, i) => ({ ...x, rank: i + 1 }));

  const myBills = settlement.bills.filter((b) => session.myResources.includes(b.resourceId));
  const my =
    session.role === 'GEN'
      ? {
          role: session.role,
          bills: myBills,
          teamProfitCents: gens.find((g) => g.teamId === session.myTeamId)?.profitCents,
          rank: gens.find((g) => g.teamId === session.myTeamId)?.rank,
        }
      : {
          role: session.role,
          bills: myBills,
          teamAvgPriceYuan: loads.find((l) => l.teamId === session.myTeamId)?.avgPriceYuan,
          rank: loads.find((l) => l.teamId === session.myTeamId)?.rank,
        };

  session.phase = 'DONE';
  const day: DayResult = { da, rt, settlement, ranking: { gens, loads }, my: my as DayResult['my'] };
  session.day = day;
  return day;
}

export { MWH };
