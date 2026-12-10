/**
 * 一场仿真：54 个主体共享一个市场，其中 N 个由人类账号控制，其余由机器人控制。
 *
 * 与单人版的关键差别：状态是**全局**的（一个市场），视图是**按账号过滤**的。
 * 所有出清（基荷/现货/结算）都在同一个 Game 上跑一次，任何账号都能触发，
 * 但会被「人类是否都已申报」的门槛拦住，避免 pc1 提前把 pc2 的申报清掉。
 */
import {
  DEFAULT_BIDS,
  MWH,
  RESOURCES,
  SETTLEMENT,
  SYSTEM,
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
  type RollingMarketSnapshot,
  type RollingResource,
  type RollingTrade,
  type SettlementResult,
  type SpotClearingResult,
  type SpotUnit,
} from '@pt/engine';
import {
  BOT_ROLLING_BEAT_MAX_BOTS,
  BOT_ROLLING_BEAT_MAX_MS,
  BOT_ROLLING_BEAT_MIN_BOTS,
  BOT_ROLLING_BEAT_MIN_MS,
  BOT_ROLLING_OPEN_BUFFER_MAX_MS,
  BOT_ROLLING_OPEN_BUFFER_MIN_MS,
  botRollingAnchorYuan,
  botRollingPriceX10,
  botRollingQty,
  clampBotRollingPriceX10,
  genBotProfile,
  retBotProfile,
  shuffleInPlace,
  type GenBotProfile,
  type RetBotProfile,
} from './botStrategy.js';
import { assignTeams, botRollingPriceRange, type GameConfig, type UserConfig } from './config.js';

export const INTERVALS = 96;
export const TEAMS_PER_SIDE = SYSTEM.teamsPerSide;

export const coalId = (i: number) => `煤机${i}`;
export const gasId = (i: number) => `燃机${i}`;
export const loadId = (i: number) => `负荷${i}`;

export type Phase = 'BASE' | 'ROLLING' | 'DA' | 'DONE';
export type Role = 'GEN' | 'RET';

export interface Team {
  teamId: string;
  role: Role;
  resources: string[];
  /** 人类账号名；缺省为机器人 */
  owner?: string;
}

export interface Human {
  name: string;
  teamId: string;
  role: Role;
  resources: string[];
}

export interface RoleOption {
  role: Role;
  current: boolean;
  /** 当前是否有可接管（或已属于自己的）对手方队伍 */
  available: boolean;
  teamId: string | null;
}

export interface SwitchRoleFailure {
  ok: false;
  violations: Array<{ code: string; message: string }>;
}

export interface Game {
  id: string;
  /** 场次名称：新开场次默认使用「场次yyyyMMdd-hh-mm-ss」 */
  name: string;
  /** 场次创建时间（毫秒时间戳） */
  createdAt: number;
  cfg: GameConfig;
  teams: Team[];
  teamById: Map<string, Team>;
  humans: Human[];
  humanByTeam: Map<string, string>;
  /** 每个账号在各角色侧认领过的队伍；切换角色后回切时优先回原位 */
  roleTeams: Map<string, Partial<Record<Role, string>>>;
  declarations: Map<string, Declaration>;
  genBids: Map<string, GenBid>;
  loadPoints: Map<string, number[]>;
  /** 人类显式提交过的资源（机器人自动视为已提交） */
  submitted: Set<string>;
  market: RollingMarket;
  /** 滚动阶段机器人分批进场队列；没有待执行动作时不设置 */
  botSchedule?: BotRollingSchedule;
  phase: Phase;
  baseResult?: ClearingResult;
  day?: DayResult;
}

export type BotRollingAction = 'FLIP' | 'QUOTE';

/** 机器人一次撮合心跳里的单个动作（按 atMs 排队执行） */
export interface BotRollingJob {
  /** 计划下单/换向时间（epoch ms） */
  atMs: number;
  teamId: string;
  blockNo: number;
  action: BotRollingAction;
  /** 预抽随机数：每资源 2 个（拆量抖动、报价），保证重启后行为一致 */
  rand: number[];
}

export interface BotRollingSchedule {
  /** 下一次心跳时间；0 表示已排空 */
  nextBeatAtMs: number;
  /** 按 atMs 升序排列的动作队列 */
  jobs: BotRollingJob[];
  /** 机器人在滚动开始时的全天实时出力预测（资源 -> MWh），用于净仓考核控制 */
  expectedRtMwh: Record<string, number>;
}

export interface DayResult {
  da: SpotClearingResult;
  rt: SpotClearingResult;
  settlement: SettlementResult;
  ranking: {
    gens: Array<{ teamId: string; owner?: string; profitCents: bigint; rank: number }>;
    loads: Array<{ teamId: string; owner?: string; avgPriceYuan: number; rank: number }>;
  };
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 默认场次名称：场次 + 本地时间 yyyyMMdd-hh-mm-ss */
export function defaultSessionName(ts = Date.now()): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `场次${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

const clampPrice10 = (yuan: number) =>
  Math.min(8_000, Math.max(2_000, Math.round(Math.min(800, Math.max(200, yuan)) * 10)));

export const perLoadRtMwh = systemLoadMwh().map((v) => v / TEAMS_PER_SIDE);
export const rtLoadMw = perLoadRtMwh.map((v) => (v * TEAMS_PER_SIDE) / 0.25);
export const perLoadDayMwh = perLoadRtMwh.reduce((sum, v) => sum + v, 0);

// ───────────────────────── 机器人策略 ─────────────────────────

const isGenProfile = (p: GenBotProfile | RetBotProfile | undefined): p is GenBotProfile =>
  Boolean(p && 'coalBaseOfferRatio' in p);
const isRetProfile = (p: GenBotProfile | RetBotProfile | undefined): p is RetBotProfile =>
  Boolean(p && 'baseLoadRatio' in p);

/** 均分总量到各段，最后一段吸收取整残差 */
function splitQty(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  const out: number[] = [];
  let used = 0;
  for (let i = 0; i < weights.length; i++) {
    const q = i === weights.length - 1 ? total - used : Math.round((total * weights[i]!) / sum);
    out.push(q);
    used += q;
  }
  return out;
}

export function botBaseDeclaration(
  resourceId: string,
  rand: () => number,
  profile?: GenBotProfile | RetBotProfile,
): Declaration {
  const jitter = (base: number, pct: number) => base * (1 + (rand() * 2 - 1) * pct);

  if (resourceId.startsWith('煤机')) {
    const gen = isGenProfile(profile) ? profile : genBotProfile('GEN1');
    const ends = [240, 330, 420, 510, 600];
    const qtys = splitQty(
      Math.round(RESOURCES.COAL.dayQuotaMwh * gen.coalBaseOfferRatio),
      [0.9, 1.1, 1, 1, 1],
    );
    const segments = ends.map((e, k) => {
      const from = k === 0 ? 240 : ends[k - 1]!;
      return {
        qty: qtys[k]!,
        priceX10: clampPrice10(
          marginalCostYuanPerMwh('COAL', (from + e) / 2) * gen.basePriceFactor * jitter(1, 0.03),
        ),
      };
    });
    for (let k = 1; k < segments.length; k++)
      if (segments[k]!.priceX10 <= segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10 + 10;
    return { resourceId, side: 'SELL', segments };
  }

  if (resourceId.startsWith('燃机')) {
    const gen = isGenProfile(profile) ? profile : genBotProfile('GEN1');
    const ends = [80, 160, 240, 320, 400];
    // 燃机没有中长期收益回收考核，基荷不再只象征性报 1,500 MWh。
    const qtys = splitQty(Math.round(RESOURCES.GAS.dayQuotaMwh * gen.gasBaseOfferRatio), [1, 1, 1, 1, 1]);
    const segments = ends.map((e, k) => {
      const from = k === 0 ? 80 : ends[k - 1]!;
      return {
        qty: qtys[k]!,
        priceX10: clampPrice10(
          marginalCostYuanPerMwh('GAS', (from + e) / 2) * gen.basePriceFactor * jitter(1, 0.03),
        ),
      };
    });
    for (let k = 1; k < segments.length; k++)
      if (segments[k]!.priceX10 <= segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10 + 10;
    return { resourceId, side: 'SELL', segments };
  }

  const ret = isRetProfile(profile) ? profile : retBotProfile('RET1');
  // 售电基荷优先锁足 80% 底仓；报价要足够高才能在统一出清里拿到量。
  const total = Math.round(perLoadDayMwh * ret.baseLoadRatio * (0.98 + rand() * 0.04));
  const ratios = [0.35, 0.25, 0.2, 0.12, 0.08];
  const qtys = splitQty(total, ratios);
  const ref = 500 + ret.baseBidPremiumYuan + (rand() * 2 - 1) * 8;
  const segments = ratios.map((_, k) => ({
    qty: qtys[k]!,
    priceX10: clampPrice10(ref * (1 - k * 0.015)),
  }));
  for (let k = 1; k < segments.length; k++)
    if (segments[k]!.priceX10 >= segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10 - 10;
  return { resourceId, side: 'BUY', segments };
}

/** 售电日前 96 点：多数照实时曲线报，少数激进画像在 95%~105% 免考带内微调 */
function botLoadPoints(profile: RetBotProfile): number[] {
  if (profile.daLoadStyle === 'FLAT') {
    return perLoadRtMwh.map((v) => Math.round(v * 10) / 10);
  }
  const avg = perLoadDayMwh / INTERVALS;
  return perLoadRtMwh.map((v) => {
    const shape = 1 + (v / avg - 1) * 0.12;
    const factor = Math.min(1.05, Math.max(0.95, shape * profile.daLoadFactor));
    return Math.round(v * factor * 10) / 10;
  });
}

export function botGenBid(
  unitId: string,
  kind: 'COAL' | 'GAS',
  rand: () => number,
  profile?: GenBotProfile,
): GenBid {
  const index = Number(unitId.match(/(\d+)$/)?.[1] ?? 1);
  const gen = profile ?? genBotProfile(`GEN${index}`);
  const ends = kind === 'COAL' ? [240, 330, 420, 510, 600] : [80, 160, 240, 320, 400];
  const segments = ends.map((e, k) => {
    const from = k === 0 ? 0 : ends[k - 1]!;
    const mid = (from + e) / 2;
    // 日前画像：保出清略压价 / 成本报价 / 高峰卡位
    const shape =
      gen.daStyle === 'COMPETITIVE'
        ? 0.96 + k * 0.008
        : gen.daStyle === 'PEAKER'
          ? 0.92 + k * 0.05
          : 1;
    return {
      endMw: e,
      priceX10: clampPrice10(
        marginalCostYuanPerMwh(kind, mid) * gen.daPriceFactor * shape * (1 + (rand() * 2 - 1) * 0.02),
      ),
    };
  });
  for (let k = 1; k < segments.length; k++)
    if (segments[k]!.priceX10 < segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10;
  return { unitId, node: kind === 'COAL' ? 2 : 1, kind, segments };
}

// ───────────────────────── 装配 ─────────────────────────

export function rollingResources(): RollingResource[] {
  const out: RollingResource[] = [];
  for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
    out.push({ resourceId: coalId(i), teamId: `GEN${i}`, kind: 'COAL' });
    out.push({ resourceId: gasId(i), teamId: `GEN${i}`, kind: 'GAS' });
    out.push({ resourceId: loadId(i), teamId: `RET${i}`, kind: 'LOAD' });
  }
  return out;
}

function emptyMarket(): RollingMarket {
  return new RollingMarket({
    sessionId: 'PRACTICE',
    resources: rollingResources(),
    publishedPosition: () => 0,
    flipCooldownSec: ROLLING.flipCooldownSec,
  });
}

let gameSeq = 0;

export function createGame(cfg: GameConfig, seed = 20261206): Game {
  const rand = mulberry32(seed);
  const teams: Team[] = [];
  for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
    teams.push({ teamId: `GEN${i}`, role: 'GEN', resources: [coalId(i), gasId(i)] });
    teams.push({ teamId: `RET${i}`, role: 'RET', resources: [loadId(i)] });
  }

  const assigned = assignTeams(cfg);
  const humans: Human[] = assigned.map((u: UserConfig & { team: string; role: Role }) => ({
    name: u.name,
    teamId: u.team,
    role: u.role,
    resources: teams.find((t) => t.teamId === u.team)!.resources,
  }));
  const humanByTeam = new Map(humans.map((h) => [h.teamId, h.name] as const));
  for (const t of teams) {
    const owner = humanByTeam.get(t.teamId);
    if (owner) t.owner = owner;
  }
  const roleTeams = new Map<string, Partial<Record<Role, string>>>();
  for (const h of humans) {
    const byRole: Partial<Record<Role, string>> = {};
    byRole[h.role] = h.teamId;
    roleTeams.set(h.name, byRole);
  }

  const declarations = new Map<string, Declaration>();
  const genByIndex = new Map<number, GenBotProfile>();
  const retByIndex = new Map<number, RetBotProfile>();
  for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
    const gen = genBotProfile(`GEN${i}`);
    const ret = retBotProfile(`RET${i}`);
    genByIndex.set(i, gen);
    retByIndex.set(i, ret);
    declarations.set(coalId(i), botBaseDeclaration(coalId(i), rand, gen));
    declarations.set(gasId(i), botBaseDeclaration(gasId(i), rand, gen));
    declarations.set(loadId(i), botBaseDeclaration(loadId(i), rand, ret));
  }

  const bidRand = mulberry32(seed + 11);
  const genBids = new Map<string, GenBid>();
  for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
    const gen = genByIndex.get(i)!;
    genBids.set(coalId(i), botGenBid(coalId(i), 'COAL', bidRand, gen));
    genBids.set(gasId(i), botGenBid(gasId(i), 'GAS', bidRand, gen));
  }

  const loadPoints = new Map<string, number[]>();
  for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
    loadPoints.set(loadId(i), botLoadPoints(retByIndex.get(i)!));
  }

  // 人类机组默认给「公告默认报价」做起点（明显低于满发边际成本，不动它要吃亏）
  for (const h of humans) {
    for (const id of h.resources) {
      const kind = id.startsWith('煤机') ? 'COAL' : id.startsWith('燃机') ? 'GAS' : null;
      if (!kind) continue;
      genBids.set(id, {
        unitId: id,
        node: kind === 'COAL' ? 2 : 1,
        kind,
        segments: DEFAULT_BIDS[kind].map((s) => ({ endMw: s.endMw, priceX10: s.priceX10 })),
      });
    }
  }

  const createdAt = Date.now();
  gameSeq += 1;
  return {
    id: `G-${createdAt}-${gameSeq}`,
    name: defaultSessionName(createdAt),
    createdAt,
    cfg,
    teams,
    teamById: new Map(teams.map((t) => [t.teamId, t] as const)),
    humans,
    humanByTeam,
    roleTeams,
    declarations,
    genBids,
    loadPoints,
    submitted: new Set<string>(),
    market: emptyMarket(),
    phase: 'BASE',
  };
}

/** 某阶段还没申报的人类账号 */
export function pendingHumans(game: Game, stage: 'BASE' | 'DA'): string[] {
  if (game.cfg.botAutoReady === false) return [];
  return game.humans
    .filter((h) => h.resources.some((r) => !game.submitted.has(`${stage}:${r}`)))
    .map((h) => h.name);
}

export function markSubmitted(game: Game, stage: 'BASE' | 'DA', resourceId: string): void {
  game.submitted.add(`${stage}:${resourceId}`);
}

// ───────────────────────── 角色切换 ─────────────────────────

/** 某角色侧第一支未被人类占用、也未被其他账号预定的队伍 */
export function findFreeTeam(game: Game, role: Role, exceptHuman?: string): Team | undefined {
  const reserved = new Set<string>();
  for (const [name, byRole] of game.roleTeams) {
    if (name === exceptHuman) continue;
    for (const teamId of Object.values(byRole)) if (teamId) reserved.add(teamId);
  }
  return game.teams.find((t) => t.role === role && !t.owner && !reserved.has(t.teamId));
}

/** 顶栏角色下拉的可用性：当前角色总是可用，另一侧只有存在空闲队伍时才可切 */
export function roleOptions(game: Game, human: Human): RoleOption[] {
  const byRole = game.roleTeams.get(human.name) ?? {};
  return (['GEN', 'RET'] as const).map((role) => {
    if (role === human.role) return { role, current: true, available: true, teamId: human.teamId };
    const reservedId = byRole[role];
    const reserved = reservedId ? game.teamById.get(reservedId) : undefined;
    const usable =
      reserved && (!reserved.owner || reserved.owner === human.name)
        ? reserved
        : findFreeTeam(game, role, human.name);
    return { role, current: false, available: Boolean(usable), teamId: usable?.teamId ?? null };
  });
}

/**
 * 把一个账号切换到另一侧角色：只更换它当前占用的队伍，市场和已成交数据都不重开。
 * 同一账号任一时刻只占一支队伍，原队伍立即交还给机器人。
 */
export function switchRole(
  game: Game,
  name: string,
  target: string,
): { ok: true; human: Human } | SwitchRoleFailure {
  const human = game.humans.find((h) => h.name === name);
  if (!human) return { ok: false, violations: [{ code: 'SESSION_NOT_OPEN', message: '未登录或会话已失效' }] };
  if (target !== 'GEN' && target !== 'RET') {
    return { ok: false, violations: [{ code: 'ROLE_INVALID', message: '角色只能是 GEN（发电商）或 RET（售电商）' }] };
  }
  if (human.role === target) return { ok: true, human };

  const byRole = game.roleTeams.get(name) ?? {};
  const reservedId = byRole[target];
  const reserved = reservedId ? game.teamById.get(reservedId) : undefined;
  const targetTeam =
    reserved && (!reserved.owner || reserved.owner === name) ? reserved : findFreeTeam(game, target, name);
  if (!targetTeam) {
    return {
      ok: false,
      violations: [
        {
          code: 'ROLE_TEAM_FULL',
          message: `${target === 'GEN' ? '发电' : '售电'}侧已经没有空闲队伍，无法切换角色`,
        },
      ],
    };
  }

  const current = game.teamById.get(human.teamId);
  if (current?.owner === name) delete current.owner;
  game.humanByTeam.delete(human.teamId);

  targetTeam.owner = name;
  game.humanByTeam.set(targetTeam.teamId, name);
  byRole[target] = targetTeam.teamId;
  game.roleTeams.set(name, byRole);

  human.teamId = targetTeam.teamId;
  human.role = target;
  human.resources = [...targetTeam.resources];
  return { ok: true, human };
}

// ───────────────────────── 各阶段 ─────────────────────────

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

/**
 * 基荷出清实际参与的申报：机器人资源始终参与；人类资源只参与已显式提交的部分。
 * 这样可以避免「没点提交」的表单默认值被出清当成正式申报。
 */
export function baseDeclarationsForClearing(game: Game): Declaration[] {
  const humanResources = new Set(game.humans.flatMap((h) => h.resources));
  return [...game.declarations.values()].filter(
    (d) => !humanResources.has(d.resourceId) || game.submitted.has(`BASE:${d.resourceId}`),
  );
}

export function runBase(game: Game): ClearingResult {
  const quota: Record<string, number> = {};
  for (const d of game.declarations.values()) {
    quota[d.resourceId] = d.resourceId.startsWith('煤机')
      ? RESOURCES.COAL.dayQuotaMwh
      : d.resourceId.startsWith('燃机')
        ? RESOURCES.GAS.dayQuotaMwh
        : RESOURCES.LOAD.dayQuotaMwh;
  }
  game.baseResult = clearBaseAuction({ declarations: baseDeclarationsForClearing(game), quotaRemainingMwh: quota });
  startRolling(game);
  return game.baseResult;
}

function forecastRtMwh(game: Game): Record<string, number> {
  const { units, bids } = buildFleet();
  const effectiveBids = bids.map((b) => game.genBids.get(b.unitId) ?? b);
  const commitment = buildCommitment(units, effectiveBids, rtLoadMw, {});
  const rt = clearSpot(units, effectiveBids, rtLoadMw, { commitment });
  const out: Record<string, number> = {};
  for (const unit of units) {
    out[unit.unitId] = rt.intervals.reduce(
      (sum, iv) => sum + (iv.outputMw[unit.unitId] ?? 0) * 0.25,
      0,
    );
  }
  return out;
}

export function startRolling(game: Game, seed = 7): void {
  const rand = mulberry32(seed);
  const base = game.baseResult!;
  const fillOf = new Map(base.fills.map((f) => [f.resourceId, f.qty]));

  const market = new RollingMarket({
    sessionId: 'PRACTICE',
    resources: rollingResources(),
    // 基荷合约全天均分 → 单个四小时标的的已发布净仓位 = 全天成交 / 6
    publishedPosition: (resourceId) => {
      const day = fillOf.get(resourceId) ?? 0;
      return mwh(Math.round((day * 16) / INTERVALS));
    },
    flipCooldownSec: ROLLING.flipCooldownSec,
  });

  // 不再在 t=0 把全部机器人挂单一次性灌入盘口：
  // 先留 5~10 秒缓冲期，再按心跳分批唤醒打乱后的机器人。
  game.botSchedule = planBotRollingSchedule(game, rand, Date.now(), forecastRtMwh(game));
  game.market = market;
  game.phase = 'ROLLING';
}

const randInt = (rand: () => number, min: number, max: number): number =>
  min + Math.floor(rand() * (max - min + 1));

interface BotJobIntent {
  blockNo: number;
  action: BotRollingAction;
}

/**
 * 生成机器人分批进场队列。
 *
 * 1. 每队先把 6 个标的打乱，避免 0 号标的永远先手；
 * 2. 按「轮次」推进，每一轮前重新洗牌机器人列表，确保编号不构成先手偏置；
 * 3. 每轮切成 2~4 个机器人的小批，每批间隔 2~5 秒；
 * 4. 第一批延后 5~10 秒，给人类同样的开盘起跑线。
 */
function planBotRollingSchedule(
  game: Game,
  rand: () => number,
  nowMs: number,
  expectedRtMwh: Record<string, number>,
): BotRollingSchedule {
  const bots = game.teams.filter((t) => !game.humanByTeam.has(t.teamId));
  const plans = new Map<string, BotJobIntent[]>();

  for (const team of bots) {
    const blocks = shuffleInPlace(Array.from({ length: 6 }, (_, i) => i), rand);
    // 换向不再预先写死：每次心跳根据实时净仓、盘口溢价与冷却动态决定。
    plans.set(team.teamId, blocks.map((blockNo) => ({ blockNo, action: 'QUOTE' as const })));
  }

  // 每一轮都把仍有动作的机器人重新洗牌，每人执行一个动作
  const rounds: Array<Array<{ teamId: string; job: BotJobIntent }>> = [];
  for (;;) {
    const active = shuffleInPlace(
      bots.map((t) => t.teamId).filter((id) => (plans.get(id)?.length ?? 0) > 0),
      rand,
    );
    if (active.length === 0) break;
    rounds.push(active.map((teamId) => ({ teamId, job: plans.get(teamId)!.shift()! })));
  }

  const jobs: BotRollingJob[] = [];
  const turns = rounds.flat();
  let atMs = nowMs + randInt(rand, BOT_ROLLING_OPEN_BUFFER_MIN_MS, BOT_ROLLING_OPEN_BUFFER_MAX_MS);
  for (let i = 0; i < turns.length; ) {
    const size = randInt(rand, BOT_ROLLING_BEAT_MIN_BOTS, BOT_ROLLING_BEAT_MAX_BOTS);
    const batch = turns.slice(i, i + size);
    i += batch.length;
    for (const { teamId, job } of batch) {
      jobs.push({
        atMs,
        teamId,
        blockNo: job.blockNo,
        action: job.action,
        // 预留足够随机数：换向判断、吃单判断、每资源拆量/报价
        rand:
          job.action === 'QUOTE'
            ? Array.from({ length: 24 }, () => rand())
            : [],
      });
    }
    atMs += randInt(rand, BOT_ROLLING_BEAT_MIN_MS, BOT_ROLLING_BEAT_MAX_MS);
  }

  return { nextBeatAtMs: jobs[0]?.atMs ?? 0, jobs, expectedRtMwh };
}

/** 某资源当日基荷 + 滚动已成交的净仓位（自然方向为正） */
export function resourceNetMwh(game: Game, resourceId: string): number {
  const isLoad = resourceId.startsWith('负荷');
  let net = game.baseResult?.fills.find((f) => f.resourceId === resourceId)?.qty ?? 0;
  for (const trade of game.market.trades()) {
    if (trade.buyResourceId === resourceId) net += isLoad ? trade.qty : -trade.qty;
    if (trade.sellResourceId === resourceId) net += isLoad ? -trade.qty : trade.qty;
  }
  return net;
}

/**
 * 净仓位 + 同方向在簿未成交量的投影。
 * 只看同方向挂单：反向挂单可能在换向时被撤销，不能拿来抵扣风险。
 */
function resourceProjectedNetMwh(
  game: Game,
  resourceId: string,
  direction: 'FORWARD' | 'REVERSE' = 'FORWARD',
): number {
  let net = resourceNetMwh(game, resourceId);
  for (const order of game.market.restingOrders({ resourceId })) {
    if (order.bucket !== direction) continue;
    const remaining = order.qty - order.filled;
    net += direction === 'FORWARD' ? remaining : -remaining;
  }
  return net;
}

/** 资源当日的目标净仓区间；煤机把 2,880 MWh 免考区纳入，售电严格 80%~120% */
function botNetTarget(game: Game, team: Team, resourceId: string): { lower: number; upper: number } {
  if (team.role === 'RET') {
    const profile = retBotProfile(team.teamId);
    // 留一点安全边距，避免最后几笔在簿成交把净仓顶出免考带
    return {
      lower: perLoadDayMwh * profile.targetLowerRatio + 100,
      upper: perLoadDayMwh * profile.targetUpperRatio - 100,
    };
  }
  const profile = genBotProfile(team.teamId);
  if (resourceId.startsWith('燃机')) {
    // 燃机没有中长期收益回收，只需受日额度约束
    return { lower: 0, upper: RESOURCES.GAS.dayQuotaMwh };
  }
  const expected = game.botSchedule?.expectedRtMwh?.[resourceId] ?? 0;
  const exempt = SETTLEMENT.genRecycle.lowPositionExemptMwh;
  const lowRef = expected * profile.netLowerRatio;
  const highRef = expected * profile.netUpperRatio;
  return {
    lower: lowRef > exempt ? lowRef + 100 : 0,
    upper: Math.max(exempt, highRef - 150),
  };
}

/** 主动吃对手方流动性：返回成交/受理数量 */
function takeLiquidity(
  game: Game,
  resourceId: string,
  blockNo: number,
  side: 'BUY' | 'SELL',
  limitPriceX10: number,
  maxQtyMwh: number,
  atMs: number,
): number {
  const depth = game.market.depth(blockNo, 20);
  const levels = side === 'SELL' ? depth.bids : depth.asks;
  let available = 0;
  for (const level of levels) {
    if (side === 'SELL' ? level.priceX10 >= limitPriceX10 : level.priceX10 <= limitPriceX10) {
      available += level.qty;
    }
  }
  const qty = Math.min(Math.floor(maxQtyMwh), Math.floor(available));
  if (qty < ROLLING.minOrderQtyMwh) return 0;
  const priceX10 = Math.min(
    ROLLING.priceMaxX10,
    Math.max(ROLLING.priceMinX10, Math.round(limitPriceX10)),
  );
  try {
    game.market.submit({ resourceId, blockNo, priceX10, qty, nowMs: atMs });
    return qty;
  } catch {
    return 0;
  }
}

function tryFlip(game: Game, teamId: string, blockNo: number, target: 'FORWARD' | 'REVERSE', atMs: number): boolean {
  if (game.market.directionOf(teamId, blockNo) === target) return true;
  if (game.market.flipCooldownRemainingSec(teamId, blockNo, atMs) > 0) return false;
  try {
    game.market.flipDirection(teamId, blockNo, atMs);
    return true;
  } catch {
    return false;
  }
}

/**
 * 发电机器人跨标的扫盘：发现明显高于公允价的买盘就主动吃单，
 * 而不是只守着自己本轮负责的标的。
 */
function genOpportunisticTake(
  game: Game,
  team: Team,
  profile: GenBotProfile,
  atMs: number,
  rand: () => number,
): boolean {
  for (let blockNo = 0; blockNo < 6; blockNo++) {
    const direction = game.market.directionOf(team.teamId, blockNo);
    const depth = game.market.depth(blockNo, 1);
    for (const resourceId of team.resources) {
      const side = game.market.sideOf(resourceId, blockNo);
      const target = botNetTarget(game, team, resourceId);
      const proj = resourceProjectedNetMwh(game, resourceId, direction);
      const quota = game.market.quota(resourceId, blockNo);
      const avail = direction === 'FORWARD' ? quota.maxForwardOrderMwh : quota.maxReverseOrderMwh;
      const room =
        direction === 'FORWARD'
          ? Math.max(0, target.upper - proj)
          : Math.max(0, proj - target.lower);
      const qty = Math.min(avail, room);
      if (qty < ROLLING.minOrderQtyMwh) continue;
      const anchor = botRollingAnchorYuan(blockNo);

      if (side === 'SELL' && depth.bestBidX10 !== null) {
        const underTarget = !resourceId.startsWith('燃机') && direction === 'FORWARD' && proj < target.lower;
        const limit = Math.round((anchor + (underTarget ? -40 : profile.takePremiumYuan)) * 10);
        const chance = underTarget ? Math.max(profile.takeChance, 0.8) : profile.takeChance;
        if (depth.bestBidX10 >= limit && rand() < chance) {
          takeLiquidity(game, resourceId, blockNo, 'SELL', limit, qty, atMs);
          return true;
        }
      } else if (side === 'BUY' && depth.bestAskX10 !== null) {
        const limit = Math.round((anchor - profile.takePremiumYuan) * 10);
        if (depth.bestAskX10 <= limit && rand() < profile.takeChance) {
          takeLiquidity(game, resourceId, blockNo, 'BUY', limit, qty, atMs);
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * 售电机器人跨标的寻找高溢价买盘/低价卖盘：
 * 净仓仍高于 80% 时换向卖出套利；净仓低于 120% 时换向低吸补仓。
 */
function retOpportunisticArbitrage(
  game: Game,
  team: Team,
  profile: RetBotProfile,
  atMs: number,
  rand: () => number,
): boolean {
  if (!profile.allowFlip) return false;
  const load = team.resources[0]!;
  const target = botNetTarget(game, team, load);
  const projSell = resourceProjectedNetMwh(game, load, 'REVERSE');
  const projBuy = resourceProjectedNetMwh(game, load, 'FORWARD');
  const anchorOf = (blockNo: number) => botRollingAnchorYuan(blockNo);

  // 高抛：找全市场最高溢价买盘
  if (projSell > target.lower + 50) {
    let best = { blockNo: -1, bidX10: -1 };
    for (let blockNo = 0; blockNo < 6; blockNo++) {
      if (game.market.directionOf(team.teamId, blockNo) !== 'FORWARD') continue;
      if (game.market.flipCooldownRemainingSec(team.teamId, blockNo, atMs) > 0) continue;
      if (game.market.quota(load, blockNo).maxReverseOrderMwh <= 0) continue;
      const bid = game.market.depth(blockNo, 1).bestBidX10;
      if (bid === null) continue;
      if (bid / 10 < anchorOf(blockNo) + profile.sellPremiumYuan) continue;
      if (bid > best.bidX10) best = { blockNo, bidX10: bid };
    }
    if (best.blockNo >= 0 && rand() < 0.75) {
      if (tryFlip(game, team.teamId, best.blockNo, 'REVERSE', atMs)) {
        const depth = game.market.depth(best.blockNo, 20);
        const limit = Math.round((anchorOf(best.blockNo) + profile.sellPremiumYuan) * 10);
        const quota = game.market.quota(load, best.blockNo);
        const room = Math.max(0, projSell - target.lower);
        const available = depth.bids
          .filter((l) => l.priceX10 >= limit)
          .reduce((sum, l) => sum + l.qty, 0);
        const qty = Math.min(quota.maxReverseOrderMwh, Math.floor(room), Math.floor(available));
        if (qty >= ROLLING.minOrderQtyMwh) {
          takeLiquidity(game, load, best.blockNo, 'SELL', limit, qty, atMs);
        }
        return true;
      }
    }
  }

  // 低吸：找全市场最低价卖盘
  if (projBuy < target.upper - 50) {
    let best = { blockNo: -1, askX10: Number.POSITIVE_INFINITY };
    for (let blockNo = 0; blockNo < 6; blockNo++) {
      if (game.market.directionOf(team.teamId, blockNo) !== 'REVERSE') continue;
      if (game.market.flipCooldownRemainingSec(team.teamId, blockNo, atMs) > 0) continue;
      if (game.market.quota(load, blockNo).maxForwardOrderMwh <= 0) continue;
      const ask = game.market.depth(blockNo, 1).bestAskX10;
      if (ask === null) continue;
      if (ask / 10 > anchorOf(blockNo) - profile.buyDiscountYuan) continue;
      if (ask < best.askX10) best = { blockNo, askX10: ask };
    }
    if (best.blockNo >= 0 && rand() < 0.75) {
      if (tryFlip(game, team.teamId, best.blockNo, 'FORWARD', atMs)) {
        const depth = game.market.depth(best.blockNo, 20);
        const limit = Math.round((anchorOf(best.blockNo) - profile.buyDiscountYuan) * 10);
        const quota = game.market.quota(load, best.blockNo);
        const room = Math.max(0, target.upper - projBuy);
        const available = depth.asks
          .filter((l) => l.priceX10 <= limit)
          .reduce((sum, l) => sum + l.qty, 0);
        const qty = Math.min(quota.maxForwardOrderMwh, Math.floor(room), Math.floor(available));
        if (qty >= ROLLING.minOrderQtyMwh) {
          takeLiquidity(game, load, best.blockNo, 'BUY', limit, qty, atMs);
        }
        return true;
      }
    }
  }
  return false;
}

/** 执行一个已到点的机器人动作；返回是否处理了该动作 */
function executeBotJob(game: Game, job: BotRollingJob): number {
  const team = game.teamById.get(job.teamId);
  if (!team) return 0;
  // 人类中途切到这支队伍后，机器人不再替人类下单
  if (game.humanByTeam.has(job.teamId)) return 0;
  const market = game.market;

  if (job.action === 'FLIP') {
    try {
      market.flipDirection(team.teamId, job.blockNo, job.atMs);
    } catch {
      /* 还在换向冷却中，跳过 */
    }
    return 1;
  }

  const isGen = team.role === 'GEN';
  const genProfile = isGen ? genBotProfile(team.teamId) : null;
  const retProfile = isGen ? null : retBotProfile(team.teamId);
  const anchorYuan = botRollingAnchorYuan(job.blockNo);
  const anchor10 = Math.round(anchorYuan * 10);
  const priceRange = botRollingPriceRange(game.cfg);
  const depth = market.depth(job.blockNo, 20);
  let direction = market.directionOf(team.teamId, job.blockNo);
  let ri = 0;
  const rand = () => job.rand[ri++] ?? 0.5;

  // 先跨标的扫一遍明显的吃单/套利机会（每轮最多一笔，避免过度扫盘）
  if (isGen && genProfile) {
    genOpportunisticTake(game, team, genProfile, job.atMs, rand);
  } else if (retProfile) {
    retOpportunisticArbitrage(game, team, retProfile, job.atMs, rand);
  }

  // ── 动态换向：根据净仓、盘口溢价与冷却决定，不再预先写死 ──
  if (isGen && genProfile) {
    const coal = team.resources.find((id) => id.startsWith('煤机'))!;
    const gas = team.resources.find((id) => id.startsWith('燃机'))!;
    const coalTarget = botNetTarget(game, team, coal);
    const coalProj = resourceProjectedNetMwh(game, coal, 'FORWARD');
    const coalNet = resourceNetMwh(game, coal);
    const gasProj = resourceProjectedNetMwh(game, gas, 'FORWARD');
    const gasUpper = RESOURCES.GAS.dayQuotaMwh;
    const cheapAsk = depth.bestAskX10 !== null && depth.bestAskX10 / 10 <= anchorYuan - 18;
    const goodBid = depth.bestBidX10 !== null && depth.bestBidX10 / 10 >= anchorYuan + 5;

    if (direction === 'FORWARD') {
      const overTarget = coalNet > coalTarget.upper + 1;
      const wantBuyback =
        genProfile.allowBuyback && overTarget && (cheapAsk || coalNet > coalTarget.upper + 200) && rand() < 0.8;
      if (wantBuyback && tryFlip(game, team.teamId, job.blockNo, 'REVERSE', job.atMs)) {
        direction = 'REVERSE';
      }
    } else {
      const mustRestore = coalNet < coalTarget.lower + 1;
      const stillHasRoom = coalProj < coalTarget.upper || gasProj < gasUpper;
      if ((mustRestore || (stillHasRoom && goodBid)) && tryFlip(game, team.teamId, job.blockNo, 'FORWARD', job.atMs)) {
        direction = 'FORWARD';
      }
    }
  } else if (retProfile) {
    const load = team.resources[0]!;
    const target = botNetTarget(game, team, load);
    const proj = resourceNetMwh(game, load);
    const quota = market.quota(load, job.blockNo);
    const highBid =
      depth.bestBidX10 !== null && depth.bestBidX10 / 10 >= anchorYuan + retProfile.sellPremiumYuan;
    const lowAsk =
      depth.bestAskX10 !== null && depth.bestAskX10 / 10 <= anchorYuan - retProfile.buyDiscountYuan;

    if (direction === 'FORWARD') {
      const mustSell = proj > target.upper;
      const arbitrageSell =
        retProfile.allowFlip && highBid && proj > target.lower + 500 && rand() < 0.55;
      const strategicSell =
        retProfile.allowFlip &&
        proj > target.lower + 100 &&
        anchorYuan >= 340 &&
        rand() < 0.35;
      if ((mustSell || arbitrageSell || strategicSell) && quota.maxReverseOrderMwh > 0) {
        if (tryFlip(game, team.teamId, job.blockNo, 'REVERSE', job.atMs)) direction = 'REVERSE';
      }
    } else {
      const mustBuy = proj < target.lower;
      const arbitrageBuy =
        retProfile.allowFlip && lowAsk && proj < target.upper - 500 && rand() < 0.55;
      if (mustBuy || arbitrageBuy) {
        if (tryFlip(game, team.teamId, job.blockNo, 'FORWARD', job.atMs)) direction = 'FORWARD';
      }
    }
  }

  // ── 逐资源：先主动吃单，再按目标净仓挂被动单 ──
  for (const resourceId of team.resources) {
    const isLoad = resourceId.startsWith('负荷');
    const isGas = resourceId.startsWith('燃机');
    const target = botNetTarget(game, team, resourceId);
    const profile = isGen ? genProfile! : retProfile!;
    const takeChance = isGen ? genProfile!.takeChance : retProfile!.takeBuyChance;
    const sellThresholdYuan = isGen ? genProfile!.takePremiumYuan : retProfile!.sellPremiumYuan;
    const buyThresholdYuan = isGen ? genProfile!.takePremiumYuan : retProfile!.takeDiscountYuan;
    const side = market.sideOf(resourceId, job.blockNo);

    const quotaBefore = market.quota(resourceId, job.blockNo);
    const projBefore = resourceProjectedNetMwh(game, resourceId, direction);
    const availBefore =
      direction === 'FORWARD' ? quotaBefore.maxForwardOrderMwh : quotaBefore.maxReverseOrderMwh;
    const roomBefore =
      direction === 'FORWARD'
        ? Math.max(0, target.upper - projBefore)
        : Math.max(0, projBefore - target.lower);

    const underTarget =
      !isLoad && !isGas && direction === 'FORWARD' && projBefore < target.lower;
    if (rand() < (underTarget ? Math.max(takeChance, 0.8) : takeChance)) {
      if (side === 'SELL') {
        const limit = Math.round((anchorYuan + (underTarget ? -40 : sellThresholdYuan)) * 10);
        if (depth.bestBidX10 !== null && depth.bestBidX10 >= limit) {
          takeLiquidity(game, resourceId, job.blockNo, 'SELL', limit, Math.min(availBefore, roomBefore), job.atMs);
        }
      } else {
        const limit = Math.round((anchorYuan - buyThresholdYuan) * 10);
        if (depth.bestAskX10 !== null && depth.bestAskX10 <= limit) {
          takeLiquidity(game, resourceId, job.blockNo, 'BUY', limit, Math.min(availBefore, roomBefore), job.atMs);
        }
      }
    }

    // 吃单后重新读取额度与投影，决定剩余被动单
    const quota = market.quota(resourceId, job.blockNo);
    const proj = resourceProjectedNetMwh(game, resourceId, direction);
    const avail = direction === 'FORWARD' ? quota.maxForwardOrderMwh : quota.maxReverseOrderMwh;
    const room =
      direction === 'FORWARD'
        ? Math.max(0, target.upper - proj)
        : Math.max(0, proj - target.lower);
    if (avail <= 0 || room <= 0) continue;

    let fraction = profile.rollingQtyFraction;
    if (isGas) fraction = Math.min(1, fraction + 0.3);
    if (isLoad) {
      if (direction === 'FORWARD' && proj < target.lower) fraction = Math.max(fraction, 0.65);
      if (direction === 'REVERSE' && proj > target.upper) fraction = Math.max(fraction, 0.65);
    } else if (!isGas && direction === 'FORWARD' && proj < target.lower) {
      fraction = Math.max(fraction, 0.7);
    }

    const qty = Math.min(
      botRollingQty(avail, quota.qcapU / MWH, rand, fraction),
      Math.floor(room),
    );
    if (qty < ROLLING.minOrderQtyMwh) continue;

    let priceX10 = botRollingPriceX10(job.blockNo, priceRange.min, priceRange.max, rand);
    let bias = isGen ? genProfile!.rollingPriceBiasYuan : 0;
    if (isGas) {
      // 燃机没有回收考核：报价至少高于分块公允价 5 元，敢于在强势盘口卖出
      bias = Math.max(bias, 5);
      priceX10 = Math.min(anchor10 + 800, Math.max(priceX10, anchor10 + 50));
    }
    // 低于目标下限时转为“补仓/追售”模式，价格至少贴近公允价
    if (!isLoad && !isGas && direction === 'FORWARD' && proj < target.lower) {
      // 已跌破 60% 目标：不再惜售，直接在公允价下方追售
      priceX10 = Math.min(priceX10, anchor10 - 200);
    }
    if (isLoad && direction === 'FORWARD' && proj < target.lower) {
      priceX10 = Math.max(priceX10, anchor10);
    }
    if (isLoad && direction === 'REVERSE') {
      // 售电卖出（高抛）只在公允价以上报价
      bias = Math.max(bias, 8);
      if (proj > target.upper) priceX10 = Math.min(priceX10, anchor10);
    }
    if (!isLoad && !isGas && direction === 'REVERSE' && proj > target.upper) {
      // 强制买回时报价更激进，优先贴近最优卖价
      priceX10 = Math.max(priceX10, anchor10 + 200);
    }
    priceX10 = clampBotRollingPriceX10(job.blockNo, priceX10, bias);
    if (isGas) priceX10 = Math.min(anchor10 + 800, Math.max(priceX10, anchor10 + 50));
    // 比赛设置里的保护区间优先于画像偏移
    priceX10 = Math.min(
      Math.round(priceRange.max * 10),
      Math.max(Math.round(priceRange.min * 10), priceX10),
    );

    try {
      market.submit({
        resourceId,
        blockNo: job.blockNo,
        priceX10,
        qty,
        nowMs: job.atMs,
      });
    } catch {
      /* 额度不足或方向已变，忽略这一笔 */
    }
  }
  return 1;
}

/**
 * 把机器人队列中所有已到点的动作补执行完（撮合心跳）。
 * 返回本次执行的动作数，便于调用方决定是否需要落盘。
 */
export function advanceRollingBots(game: Game, nowMs = Date.now()): number {
  if (game.phase !== 'ROLLING') return 0;
  const schedule = game.botSchedule;
  if (!schedule || schedule.jobs.length === 0) return 0;
  if (nowMs < schedule.nextBeatAtMs) return 0;

  let executed = 0;
  while (schedule.jobs.length > 0 && schedule.jobs[0]!.atMs <= nowMs) {
    const job = schedule.jobs.shift()!;
    executed += executeBotJob(game, job);
  }
  schedule.nextBeatAtMs = schedule.jobs[0]?.atMs ?? 0;
  return executed;
}

export interface RollingCloseResult {
  trades: RollingTrade[];
  cancelledOrders: number;
}

/**
 * 滚动撮合收盘：连续撮合没有统一出清价，出清动作 = 撤销全部未成交挂单、
 * 保留已成交、关闭盘口并进入日前申报阶段。
 */
export function runRolling(game: Game): RollingCloseResult {
  // 收盘前先补执行所有已到点的机器人动作（未到点的不再插入盘口）
  advanceRollingBots(game);
  const events = game.market.close();
  game.phase = 'DA';
  delete game.botSchedule;
  return {
    trades: game.market.trades(),
    cancelledOrders: events.filter((e) => e.type === 'ORDER_CANCELLED').length,
  };
}

export function buildFleet(): { units: SpotUnit[]; bids: GenBid[] } {
  const units: SpotUnit[] = [];
  const bids: GenBid[] = [];
  for (const kind of ['COAL', 'GAS'] as const) {
    const t = UNIT_TECH[kind];
    const node = kind === 'COAL' ? 2 : 1;
    for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
      const unitId = kind === 'COAL' ? coalId(i) : gasId(i);
      units.push({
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
      });
      bids.push({
        unitId,
        node,
        kind,
        segments: DEFAULT_BIDS[kind].map((s) => ({ endMw: s.endMw, priceX10: s.priceX10 })),
      });
    }
  }
  return { units, bids };
}

export function runDay(game: Game): DayResult {
  const base = game.baseResult!;
  // 兜底：若用户未显式点滚动「出清」，现货出清前也先收盘，避免盘口继续可交易
  advanceRollingBots(game);
  game.market.close();
  delete game.botSchedule;
  const { units, bids } = buildFleet();
  const effectiveBids = bids.map((b) => game.genBids.get(b.unitId) ?? b);

  const daLoadMwh = new Array<number>(INTERVALS).fill(0);
  for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
    const pts = game.loadPoints.get(loadId(i))!;
    for (let t = 0; t < INTERVALS; t++) daLoadMwh[t]! += pts[t]!;
  }
  const daLoadMw = daLoadMwh.map((v) => v / 0.25);

  const commitment = buildCommitment(units, effectiveBids, daLoadMw, {});
  const da = clearSpot(units, effectiveBids, daLoadMw, { commitment });
  const rt = clearSpot(units, effectiveBids, rtLoadMw, { commitment });
  const trades = game.market.trades();

  const genInputs = (kind: 'COAL' | 'GAS'): ResourceSettlementInput[] => {
    const out: ResourceSettlementInput[] = [];
    for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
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
  for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
    const id = loadId(i);
    const pts = game.loadPoints.get(id)!;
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
      ...(game.humanByTeam.has(teamId) ? { owner: game.humanByTeam.get(teamId)! } : {}),
      profitCents,
      rank: 0,
    }))
    .sort((a, b) => (b.profitCents > a.profitCents ? 1 : -1))
    .map((x, i) => ({ ...x, rank: i + 1 }));

  const loads = [...loadTeams.entries()]
    .map(([teamId, v]) => ({
      teamId,
      ...(game.humanByTeam.has(teamId) ? { owner: game.humanByTeam.get(teamId)! } : {}),
      avgPriceYuan: v.mwh > 0 ? Number(v.cost) / 100 / v.mwh : 0,
      rank: 0,
    }))
    .sort((a, b) => a.avgPriceYuan - b.avgPriceYuan)
    .map((x, i) => ({ ...x, rank: i + 1 }));

  game.phase = 'DONE';
  game.day = { da, rt, settlement, ranking: { gens, loads } };
  return game.day;
}

// ───────────────────────── 场次持久化（重启恢复） ─────────────────────────

export interface SerializedGame {
  version: 1;
  id: string;
  name: string;
  createdAt: number;
  cfg: GameConfig;
  humans: Human[];
  teams: Team[];
  roleTeams: Array<[string, Partial<Record<Role, string>>]>;
  declarations: Array<[string, Declaration]>;
  genBids: Array<[string, GenBid]>;
  loadPoints: Array<[string, number[]]>;
  submitted: string[];
  phase: Phase;
  baseResult?: ClearingResult;
  day?: DayResult;
  market: RollingMarketSnapshot;
  botSchedule?: BotRollingSchedule;
}

/** 把整场状态转成可落库的 JSON 结构（Map/Set 展开，盘口走引擎快照） */
export function serializeGame(game: Game): SerializedGame {
  return {
    version: 1,
    id: game.id,
    name: game.name,
    createdAt: game.createdAt,
    cfg: game.cfg,
    humans: game.humans,
    teams: game.teams,
    roleTeams: [...game.roleTeams.entries()],
    declarations: [...game.declarations.entries()],
    genBids: [...game.genBids.entries()],
    loadPoints: [...game.loadPoints.entries()],
    submitted: [...game.submitted],
    phase: game.phase,
    ...(game.baseResult ? { baseResult: game.baseResult } : {}),
    ...(game.day ? { day: game.day } : {}),
    market: game.market.toSnapshot(),
    ...(game.botSchedule ? { botSchedule: game.botSchedule } : {}),
  };
}

/** 反向恢复：用于服务重启后接着上一场继续练习 */
export function deserializeGame(s: SerializedGame): Game {
  const teamById = new Map(s.teams.map((t) => [t.teamId, t] as const));
  const humanByTeam = new Map(s.humans.map((h) => [h.teamId, h.name] as const));
  return {
    id: s.id,
    name: s.name,
    createdAt: s.createdAt,
    cfg: s.cfg,
    teams: s.teams,
    teamById,
    humans: s.humans,
    humanByTeam,
    roleTeams: new Map(s.roleTeams),
    declarations: new Map(s.declarations),
    genBids: new Map(s.genBids),
    loadPoints: new Map(s.loadPoints),
    submitted: new Set(s.submitted),
    market: RollingMarket.fromSnapshot(s.market),
    phase: s.phase,
    ...(s.baseResult ? { baseResult: s.baseResult } : {}),
    ...(s.day ? { day: s.day } : {}),
    ...(s.botSchedule
      ? { botSchedule: { ...s.botSchedule, expectedRtMwh: s.botSchedule.expectedRtMwh ?? {} } }
      : {}),
  };
}

// ───────────────────────── 我的成交（各阶段出清后） ─────────────────────────

const round2 = (v: number) => Math.round(v * 100) / 100;
const priceAvgC = (qtys: number[], prices: number[]) => {
  const total = qtys.reduce((s, q) => s + q, 0);
  return total > 0 ? Math.round(qtys.reduce((s, q, i) => s + q * (prices[i] ?? 0), 0) / total) : null;
};
const energyYuan = (qtys: number[], prices: number[]) =>
  round2(qtys.reduce((s, q, i) => s + q * (prices[i] ?? 0), 0) / 100);

/**
 * 一个账号在「基荷 / 滚动 / 现货」三个阶段各自的成交明细。
 * 全部从 Game 的持久状态派生：出清后刷新页面、切换角色都还能看到，
 * 不依赖某一次出清请求的响应体。
 */
export function myTrades(game: Game, h: Human) {
  const mine = new Set(h.resources);

  const base = game.baseResult
    ? (() => {
        const fills = game.baseResult.fills
          .filter((f) => mine.has(f.resourceId))
          .map((f) => ({
            resourceId: f.resourceId,
            qty: f.qty,
            priceC: f.priceC,
            amountYuan: round2((f.qty * f.priceC) / 100),
          }));
        return {
          priceC: game.baseResult.priceC,
          volumeMwh: fills.reduce((s, f) => s + f.qty, 0),
          amountYuan: round2(fills.reduce((s, f) => s + f.amountYuan, 0)),
          fills,
        };
      })()
    : null;

  const rollingTrades = game.market
    .trades()
    .filter((t) => mine.has(t.buyResourceId) || mine.has(t.sellResourceId))
    .map((t) => {
      const isBuy = mine.has(t.buyResourceId);
      return {
        blockNo: t.blockNo,
        side: (isBuy ? 'BUY' : 'SELL') as 'BUY' | 'SELL',
        resourceId: isBuy ? t.buyResourceId : t.sellResourceId,
        counterpartyResourceId: isBuy ? t.sellResourceId : t.buyResourceId,
        qty: t.qty,
        priceC: t.priceC,
        amountYuan: round2((t.qty * t.priceC) / 100),
      };
    });
  const rolling = {
    volumeMwh: rollingTrades.reduce((s, t) => s + t.qty, 0),
    amountYuan: round2(rollingTrades.reduce((s, t) => s + t.amountYuan, 0)),
    trades: rollingTrades,
  };

  const spot = game.day
    ? (() => {
        const rows = h.resources.map((resourceId) => {
          const isLoad = resourceId.startsWith('负荷');
          const kind = isLoad ? 'LOAD' : resourceId.startsWith('煤机') ? 'COAL' : 'GAS';
          const node = isLoad ? 3 : kind === 'COAL' ? 2 : 1;

          const daQty = isLoad
            ? (game.loadPoints.get(resourceId) ?? []).map((v) => v)
            : game.day!.da.intervals.map((iv) => (iv.outputMw[resourceId] ?? 0) * 0.25);
          const rtQty = isLoad
            ? perLoadRtMwh
            : game.day!.rt.intervals.map((iv) => (iv.outputMw[resourceId] ?? 0) * 0.25);

          const daPrice = isLoad
            ? game.day!.da.intervals.map((iv) => iv.uniformPriceC)
            : game.day!.da.intervals.map((iv) => iv.nodePriceC[node] ?? 0);
          const rtPrice = isLoad
            ? game.day!.rt.intervals.map((iv) => iv.uniformPriceC)
            : game.day!.rt.intervals.map((iv) => iv.nodePriceC[node] ?? 0);

          return {
            resourceId,
            kind,
            daMwh: round2(daQty.reduce((s, q) => s + q, 0)),
            rtMwh: round2(rtQty.reduce((s, q) => s + q, 0)),
            daAvgPriceC: priceAvgC(daQty, daPrice),
            rtAvgPriceC: priceAvgC(rtQty, rtPrice),
            daAmountYuan: energyYuan(daQty, daPrice),
            rtAmountYuan: energyYuan(rtQty, rtPrice),
          };
        });
        return {
          rows,
          daMwh: round2(rows.reduce((s, r) => s + r.daMwh, 0)),
          rtMwh: round2(rows.reduce((s, r) => s + r.rtMwh, 0)),
          amountYuan: round2(rows.reduce((s, r) => s + r.daAmountYuan + r.rtAmountYuan, 0)),
        };
      })()
    : null;

  return { phase: game.phase, base, rolling, spot };
}
