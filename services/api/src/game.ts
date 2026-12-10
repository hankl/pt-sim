/**
 * 一场仿真：60 个主体共享一个市场，其中 N 个由人类账号控制，其余由机器人控制。
 *
 * 与单人版的关键差别：状态是**全局**的（一个市场），视图是**按账号过滤**的。
 * 所有出清（基荷/现货/结算）都在同一个 Game 上跑一次，任何账号都能触发，
 * 但会被「人类是否都已申报」的门槛拦住，避免 pc1 提前把 pc2 的申报清掉。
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
  botRollingPriceX10,
  botRollingQty,
  shuffleInPlace,
} from './botStrategy.js';
import { assignTeams, botRollingPriceRange, type GameConfig, type UserConfig } from './config.js';

export const INTERVALS = 96;
export const TEAMS_PER_SIDE = 30;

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

// ───────────────────────── 机器人策略 ─────────────────────────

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
    for (let k = 1; k < segments.length; k++)
      if (segments[k]!.priceX10 <= segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10 + 10;
    return { resourceId, side: 'SELL', segments };
  }
  if (resourceId.startsWith('燃机')) {
    const ends = [80, 160, 240, 320, 400];
    const segments = ends.map((e, k) => {
      const from = k === 0 ? 80 : ends[k - 1]!;
      return { qty: 300, priceX10: clampPrice10(marginalCostYuanPerMwh('GAS', (from + e) / 2) * jitter(1.02, 0.04)) };
    });
    for (let k = 1; k < segments.length; k++)
      if (segments[k]!.priceX10 <= segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10 + 10;
    return { resourceId, side: 'SELL', segments };
  }
  const expectedSpot = 395 + rand() * 70;
  const ratios = [0.35, 0.25, 0.2, 0.12, 0.08];
  const segments = ratios.map((r, k) => ({
    qty: Math.round(11_387.3 * (0.95 + rand() * 0.15) * r),
    priceX10: clampPrice10(expectedSpot * (1.12 - k * 0.06)),
  }));
  for (let k = 1; k < segments.length; k++)
    if (segments[k]!.priceX10 >= segments[k - 1]!.priceX10) segments[k]!.priceX10 = segments[k - 1]!.priceX10 - 10;
  return { resourceId, side: 'BUY', segments };
}

export function botGenBid(unitId: string, kind: 'COAL' | 'GAS', rand: () => number): GenBid {
  const ends = kind === 'COAL' ? [240, 330, 420, 510, 600] : [80, 160, 240, 320, 400];
  const segments = ends.map((e, k) => {
    const from = k === 0 ? ends[0]! - (kind === 'COAL' ? 0 : 0) : ends[k - 1]!;
    const mid = (from + e) / 2;
    return { endMw: e, priceX10: clampPrice10(marginalCostYuanPerMwh(kind, mid) * (1 + rand() * 0.1)) };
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
  for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
    declarations.set(coalId(i), botBaseDeclaration(coalId(i), rand));
    declarations.set(gasId(i), botBaseDeclaration(gasId(i), rand));
    declarations.set(loadId(i), botBaseDeclaration(loadId(i), rand));
  }

  const bidRand = mulberry32(seed + 11);
  const genBids = new Map<string, GenBid>();
  for (let i = 1; i <= TEAMS_PER_SIDE; i++) {
    genBids.set(coalId(i), botGenBid(coalId(i), 'COAL', bidRand));
    genBids.set(gasId(i), botGenBid(gasId(i), 'GAS', bidRand));
  }

  const loadPoints = new Map<string, number[]>();
  for (let i = 1; i <= TEAMS_PER_SIDE; i++) loadPoints.set(loadId(i), perLoadRtMwh.map((v) => Math.round(v * 10) / 10));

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
  game.botSchedule = planBotRollingSchedule(game, rand, Date.now());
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
function planBotRollingSchedule(game: Game, rand: () => number, nowMs: number): BotRollingSchedule {
  const bots = game.teams.filter((t) => !game.humanByTeam.has(t.teamId));
  const plans = new Map<string, BotJobIntent[]>();

  for (const team of bots) {
    const index = Number(team.teamId.replace(/\D/g, ''));
    const blocks = shuffleInPlace(Array.from({ length: 6 }, (_, i) => i), rand);
    const jobs: BotJobIntent[] = [];
    for (const blockNo of blocks) {
      // 部分发电队在中后段换向，和人类一样需要先撤单再反向报价
      if (team.role === 'GEN' && index % 5 === 0 && blockNo >= 2) {
        jobs.push({ blockNo, action: 'FLIP' });
      }
      jobs.push({ blockNo, action: 'QUOTE' });
    }
    plans.set(team.teamId, jobs);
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
        // 每个资源需要「拆量抖动 + 偏差档位 + 偏差幅度 + 方向」四个随机数
        rand:
          job.action === 'QUOTE'
            ? Array.from({ length: (game.teamById.get(teamId)?.resources.length ?? 1) * 4 }, () => rand())
            : [],
      });
    }
    atMs += randInt(rand, BOT_ROLLING_BEAT_MIN_MS, BOT_ROLLING_BEAT_MAX_MS);
  }

  return { nextBeatAtMs: jobs[0]?.atMs ?? 0, jobs };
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

  const bucket = market.directionOf(team.teamId, job.blockNo) === 'FORWARD' ? 'FORWARD' : 'REVERSE';
  const priceRange = botRollingPriceRange(game.cfg);
  let ri = 0;
  const rand = () => job.rand[ri++] ?? 0.5;

  for (const resourceId of team.resources) {
    const quota = market.quota(resourceId, job.blockNo);
    const maxAvail = bucket === 'FORWARD' ? quota.maxForwardOrderMwh : quota.maxReverseOrderMwh;
    const qty = botRollingQty(maxAvail, quota.qcapU / MWH, rand);
    if (qty <= 0) continue;
    try {
      market.submit({
        resourceId,
        blockNo: job.blockNo,
        priceX10: botRollingPriceX10(job.blockNo, priceRange.min, priceRange.max, rand),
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
    ...(s.botSchedule ? { botSchedule: s.botSchedule } : {}),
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
