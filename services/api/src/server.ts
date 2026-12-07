import Fastify, { type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  RESOURCES,
  RuleError,
  UNIT_TECH,
  marginalCostYuanPerMwh,
  validateBaseDeclaration,
  validateGenBid,
  type Declaration,
  type GenBid,
} from '@pt/engine';
import { assignTeams, loadGameConfig, saveGameConfig, type GameConfig, type UserConfig } from './config.js';
import { Auth } from './auth.js';
import {
  INTERVALS,
  TEAMS_PER_SIDE,
  createGame,
  loadId,
  markSubmitted,
  pendingHumans,
  perLoadRtMwh,
  runBase,
  runDay,
  type Game,
  type Human,
} from './game.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = Fastify({ logger: false });

// ───────────────────────── 启动配置 ─────────────────────────
let cfg: GameConfig = loadGameConfig();
let auth = new Auth(cfg.users.map((u) => ({ name: u.name, password: u.password ?? cfg.defaultPassword })));
let game: Game = createGame(cfg);

function logStartup(): void {
  const humanCount = game.humans.length;
  console.log(
    `人类账号 ${humanCount} 个：${game.humans.map((h) => `${h.name}(${h.teamId})`).join('、')}；` +
      `机器人 ${game.teams.length - humanCount} 个；默认口令 ${cfg.defaultPassword}`,
  );
}

if (auth.list().length === 0) {
  throw new Error('没有任何人类账号，请检查 config/game.json 或 PT_USERS');
}
logStartup();

/** 应用新配置：重建账号表与整场状态（市场状态在内存里，等同于重开一场） */
function applyConfig(next: GameConfig): void {
  assignTeams(next); // 容量校验，失败时抛错且不改动当前状态
  cfg = next;
  auth = new Auth(cfg.users.map((u) => ({ name: u.name, password: u.password ?? cfg.defaultPassword })));
  game = createGame(cfg);
  logStartup();
}

// ───────────────────────── 工具 ─────────────────────────
function jsonSafe<T>(v: T): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x)));
}

function tokenOf(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
}

function requireHuman(req: FastifyRequest): Human {
  const name = auth.whoami(tokenOf(req));
  const human = game.humans.find((h) => h.name === name);
  if (!human) throw new RuleError([{ code: 'SESSION_NOT_OPEN', message: '未登录或会话已失效' }]);
  return human;
}

function myResourcesOf(h: Human): string[] {
  return h.resources;
}

function summarize() {
  if (!game.day) return null;
  const rt = game.day.rt.intervals;
  const da = game.day.da.intervals;
  const range = (xs: number[]) => [Math.min(...xs), Math.max(...xs)];
  return {
    daUniform: range(da.map((i) => i.uniformPriceC)),
    rtUniform: range(rt.map((i) => i.uniformPriceC)),
    congestedIntervals: rt.filter((i) => i.congested).length,
    startups: Object.entries(game.day.da.startups)
      .filter(([, n]) => n > 0)
      .map(([id, n]) => ({ id, n })),
    checks: game.day.rt.checks,
    balanced: game.day.settlement.checks.balanced,
    pools: game.day.settlement.pools,
    benchmarks: game.day.settlement.benchmarks,
  };
}

app.setErrorHandler((err, _req, reply) => {
  if (err instanceof RuleError) {
    const status = err.code === 'SESSION_NOT_OPEN' ? 401 : 400;
    reply.status(status).send({ error: 'RULE', violations: err.violations });
    return;
  }
  reply.status(500).send({ error: 'INTERNAL', message: (err as Error).message });
});

// ───────────────────────── 认证 ─────────────────────────
app.post<{ Body: { username: string; password: string } }>('/api/login', async (req, reply) => {
  const { username, password } = req.body ?? ({} as { username: string; password: string });
  const token = auth.login(username, password);
  if (!token) {
    reply.status(401).send({ error: 'BAD_CREDENTIALS', message: '账号或口令不正确' });
    return;
  }
  const human = game.humans.find((h) => h.name === username)!;
  return { token, user: jsonSafe(human) };
});

app.post('/api/logout', async () => ({ ok: true }));

app.get('/api/me', async (req) => {
  const name = auth.whoami(tokenOf(req));
  const human = game.humans.find((h) => h.name === name);
  if (!human) return { authenticated: false, accounts: auth.list() };
  return jsonSafe({ authenticated: true, user: human, accounts: auth.list() });
});

// ───────────────────────── 场次 ─────────────────────────
app.get('/api/session', async (req) => {
  const h = requireHuman(req);
  return jsonSafe({
    phase: game.phase,
    myTeamId: h.teamId,
    role: h.role,
    myResources: myResourcesOf(h),
    baseCleared: !!game.baseResult,
    dayReady: !!game.day,
    basePrice: game.baseResult?.priceC ?? null,
    baseVolume: game.baseResult?.volume ?? null,
    pendingBase: pendingHumans(game, 'BASE'),
    pendingDa: pendingHumans(game, 'DA'),
    humans: game.humans.map((x) => ({ name: x.name, teamId: x.teamId, role: x.role, resources: x.resources })),
    teams: game.teams.length,
  });
});

app.post('/api/game/reset', async (req) => {
  requireHuman(req);
  game = createGame(cfg);
  return { ok: true, gameId: game.id };
});

// ───────────────────────── 设置（真实用户 / 机器人） ─────────────────────────
const NAME_RE = /^[\w\u4e00-\u9fa5.@-]{1,32}$/;

function settingsView() {
  const assigned = assignTeams(cfg);
  return {
    totalTeams: cfg.totalTeams,
    genTeams: cfg.genTeams,
    retTeams: cfg.retTeams,
    defaultPassword: cfg.defaultPassword,
    realUsers: assigned.length,
    agents: Math.max(0, cfg.totalTeams - assigned.length),
    phase: game.phase,
    envOverride: Boolean(process.env.PT_USERS),
    users: assigned.map((u) => ({
      name: u.name,
      role: u.role,
      team: u.team,
      customPassword: Boolean(u.password && u.password !== cfg.defaultPassword),
    })),
  };
}

app.get('/api/settings', async (req) => {
  requireHuman(req);
  return settingsView();
});

app.put<{ Body: { users?: Array<{ name?: string; role?: string; password?: string | null }>; defaultPassword?: string } }>(
  '/api/settings',
  async (req) => {
    requireHuman(req);
    const me = auth.whoami(tokenOf(req))!;
    const body = req.body ?? {};
    const rawUsers = Array.isArray(body.users) ? body.users : [];
    const violations: Array<{ code: string; message: string }> = [];

    const defaultPassword = (body.defaultPassword ?? cfg.defaultPassword).trim();
    if (defaultPassword.length < 4) violations.push({ code: 'PASSWORD_TOO_SHORT', message: '统一口令至少 4 位' });

    const users: UserConfig[] = [];
    const seen = new Set<string>();
    const prevPassword = new Map(cfg.users.map((u) => [u.name, u.password] as const));
    for (const [i, u] of rawUsers.entries()) {
      const name = String(u?.name ?? '').trim();
      if (!name) return { ok: false, violations: [{ code: 'NAME_REQUIRED', message: `第 ${i + 1} 个账号缺少名称` }] };
      if (!NAME_RE.test(name)) violations.push({ code: 'NAME_INVALID', message: `账号「${name}」只能含字母、数字、下划线、中文、@ 和 -，长度 1~32` });
      if (seen.has(name)) violations.push({ code: 'NAME_DUPLICATE', message: `账号「${name}」重复` });
      seen.add(name);
      const role = u?.role === 'RET' ? 'RET' : u?.role === 'GEN' ? 'GEN' : undefined;
      if (!role) violations.push({ code: 'ROLE_INVALID', message: `账号「${name}」须选择发电商或售电商` });
      const rawPassword = u?.password;
      const password = rawPassword == null ? '' : String(rawPassword).trim();
      // 留空表示沿用该账号此前的口令；显式传 null 表示恢复统一默认口令
      const keep = rawPassword === null ? undefined : password || prevPassword.get(name) || undefined;
      users.push({ name, ...(role ? { role } : {}), ...(keep ? { password: keep } : {}) });
    }

    if (users.length === 0) violations.push({ code: 'NO_USERS', message: '至少保留 1 个真实用户' });
    if (!seen.has(me)) violations.push({ code: 'SELF_REMOVED', message: `不能删除或改名当前登录账号「${me}」` });
    if (users.length > cfg.totalTeams) {
      violations.push({ code: 'TOO_MANY_USERS', message: `真实用户 ${users.length} 个，超过总主体 ${cfg.totalTeams} 个` });
    }
    const genCount = users.filter((u) => u.role === 'GEN').length;
    const retCount = users.filter((u) => u.role === 'RET').length;
    if (genCount > cfg.genTeams) violations.push({ code: 'GEN_FULL', message: `发电商 ${genCount} 个，超过 ${cfg.genTeams} 支队伍` });
    if (retCount > cfg.retTeams) violations.push({ code: 'RET_FULL', message: `售电商 ${retCount} 个，超过 ${cfg.retTeams} 支队伍` });
    if (violations.length > 0) return { ok: false, violations };

    const next: GameConfig = { ...cfg, defaultPassword, users };
    try {
      assignTeams(next);
    } catch (e) {
      return { ok: false, violations: [{ code: 'ASSIGN_FAILED', message: (e as Error).message }] };
    }
    saveGameConfig(next);
    applyConfig(next);
    return { ok: true, restarted: true, ...settingsView() };
  },
);

// ───────────────────────── 基荷 ─────────────────────────
app.get('/api/base/my', async (req) => {
  const h = requireHuman(req);
  return jsonSafe(
    myResourcesOf(h).map((id) => ({
      resourceId: id,
      side: id.startsWith('负荷') ? 'BUY' : 'SELL',
      quota: id.startsWith('煤机')
        ? RESOURCES.COAL.dayQuotaMwh
        : id.startsWith('燃机')
          ? RESOURCES.GAS.dayQuotaMwh
          : RESOURCES.LOAD.dayQuotaMwh,
      declared: game.declarations.get(id),
      submitted: game.submitted.has(`BASE:${id}`),
    })),
  );
});

app.post<{ Body: { resourceId: string; segments: Array<{ qty: number; priceX10: number }> } }>(
  '/api/base/declare',
  async (req) => {
    const h = requireHuman(req);
    const { resourceId, segments } = req.body;
    if (!myResourcesOf(h).includes(resourceId)) throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: '不是你的资源' }]);
    const decl: Declaration = {
      resourceId,
      side: resourceId.startsWith('负荷') ? 'BUY' : 'SELL',
      segments,
    };
    const quota = resourceId.startsWith('煤机')
      ? RESOURCES.COAL.dayQuotaMwh
      : resourceId.startsWith('燃机')
        ? RESOURCES.GAS.dayQuotaMwh
        : RESOURCES.LOAD.dayQuotaMwh;
    const violations = validateBaseDeclaration(decl, quota);
    if (violations.length > 0) return { ok: false, violations };
    game.declarations.set(resourceId, decl);
    markSubmitted(game, 'BASE', resourceId);
    return { ok: true };
  },
);

app.post('/api/base/preview', async (req) => {
  const h = requireHuman(req);
  const { clearBaseAuction } = await import('@pt/engine');
  const quota: Record<string, number> = {};
  for (const d of game.declarations.values()) {
    quota[d.resourceId] = d.resourceId.startsWith('煤机')
      ? RESOURCES.COAL.dayQuotaMwh
      : d.resourceId.startsWith('燃机')
        ? RESOURCES.GAS.dayQuotaMwh
        : RESOURCES.LOAD.dayQuotaMwh;
  }
  const r = clearBaseAuction({ declarations: [...game.declarations.values()], quotaRemainingMwh: quota });
  return jsonSafe({
    volume: r.volume,
    priceC: r.priceC,
    buyMarginalX10: r.buyMarginalX10,
    sellMarginalX10: r.sellMarginalX10,
    mine: r.fills.filter((f) => myResourcesOf(h).includes(f.resourceId)),
    marginal: r.marginal,
  });
});

app.post<{ Body: { force?: boolean } }>('/api/run/base', async (req) => {
  const h = requireHuman(req);
  if (game.phase !== 'BASE') throw new RuleError([{ code: 'SESSION_NOT_OPEN', message: '基荷场次已结束' }]);
  const pending = pendingHumans(game, 'BASE');
  if (pending.length > 0 && !req.body?.force) {
    return { ok: false, pending, message: `等待 ${pending.join('、')} 完成申报（可强制出清）` };
  }
  const r = runBase(game);
  return jsonSafe({
    ok: true,
    volume: r.volume,
    priceC: r.priceC,
    mine: r.fills.filter((f) => myResourcesOf(h).includes(f.resourceId)),
  });
});

// ───────────────────────── 滚动 ─────────────────────────
app.get<{ Querystring: { block?: string } }>('/api/rolling/book', async (req) => {
  const h = requireHuman(req);
  const block = Number(req.query.block ?? 2);
  const depth = game.market.depth(block, 12);
  return jsonSafe({
    depth,
    trades: game.market.trades(block).slice(-12),
    mine: game.market.restingOrders({ teamId: h.teamId, blockNo: block }),
    direction: game.market.directionOf(h.teamId, block),
    quotas: myResourcesOf(h).map((id) => ({ resourceId: id, ...game.market.quota(id, block) })),
  });
});

app.post<{ Body: { resourceId: string; blockNo: number; priceX10: number; qty: number } }>(
  '/api/rolling/order',
  async (req) => {
    const h = requireHuman(req);
    const { resourceId, blockNo, priceX10, qty } = req.body;
    if (!myResourcesOf(h).includes(resourceId)) throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: '不是你的资源' }]);
    const r = game.market.submit({ resourceId, blockNo, priceX10, qty, nowMs: Date.now() });
    return jsonSafe({ order: r.order, trades: r.trades });
  },
);

app.post<{ Body: { orderId: string } }>('/api/rolling/cancel', async (req) => {
  requireHuman(req);
  return jsonSafe({ events: game.market.cancel(req.body.orderId, Date.now()) });
});

app.post<{ Body: { blockNo: number } }>('/api/rolling/flip', async (req) => {
  const h = requireHuman(req);
  return jsonSafe({ events: game.market.flipDirection(h.teamId, req.body.blockNo, Date.now()) });
});

// ───────────────────────── 日前 ─────────────────────────
app.get('/api/da/info', async (req) => {
  const h = requireHuman(req);
  return jsonSafe(
    myResourcesOf(h).map((id) => {
      if (id.startsWith('负荷')) {
        return {
          resourceId: id,
          type: 'LOAD',
          frozenRt: perLoadRtMwh.map((v) => Math.round(v * 100) / 100),
          declared: game.loadPoints.get(id)!,
          lower: perLoadRtMwh.map((v) => Math.round(v * 0.9 * 10) / 10),
          upper: perLoadRtMwh.map((v) => Math.round(v * 1.1 * 10) / 10),
          submitted: game.submitted.has(`DA:${id}`),
        };
      }
      const kind = id.startsWith('煤机') ? 'COAL' : 'GAS';
      return {
        resourceId: id,
        type: 'GEN',
        kind,
        tech: UNIT_TECH[kind],
        bid: game.genBids.get(id),
        submitted: game.submitted.has(`DA:${id}`),
        costAnchor: [0, 0.25, 0.5, 0.75, 1].map((f) => {
          const mw = UNIT_TECH[kind].minMw + (UNIT_TECH[kind].maxMw - UNIT_TECH[kind].minMw) * f;
          return { mw: Math.round(mw), marginal: Math.round(marginalCostYuanPerMwh(kind, mw) * 10) / 10 };
        }),
      };
    }),
  );
});

app.post<{ Body: { resourceId: string; segments: Array<{ endMw: number; priceX10: number }> } }>(
  '/api/da/gen',
  async (req) => {
    const h = requireHuman(req);
    const { resourceId, segments } = req.body;
    if (!myResourcesOf(h).includes(resourceId)) throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: '不是你的资源' }]);
    const kind = resourceId.startsWith('煤机') ? 'COAL' : 'GAS';
    const bid: GenBid = { unitId: resourceId, node: kind === 'COAL' ? 2 : 1, kind, segments };
    const violations = validateGenBid(bid);
    if (violations.length > 0) return { ok: false, violations };
    game.genBids.set(resourceId, bid);
    markSubmitted(game, 'DA', resourceId);
    return { ok: true };
  },
);

app.post<{ Body: { resourceId: string; points: number[] } }>('/api/da/load', async (req) => {
  const h = requireHuman(req);
  const { resourceId, points } = req.body;
  if (!myResourcesOf(h).includes(resourceId)) throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: '不是你的资源' }]);
  if (points.length !== INTERVALS) throw new RuleError([{ code: 'SEG_QTY_MIN', message: '须为 96 点' }]);
  const violations: Array<{ code: string; message: string }> = [];
  points.forEach((v, i) => {
    if (v < perLoadRtMwh[i]! * 0.9 - 1e-9 || v > perLoadRtMwh[i]! * 1.1 + 1e-9) {
      violations.push({ code: 'QUOTA_EXCEEDED', message: `第 ${i + 1} 点超界` });
    }
  });
  if (violations.length > 0) return { ok: false, violations };
  game.loadPoints.set(resourceId, points.map((v) => Math.round(v * 10) / 10));
  markSubmitted(game, 'DA', resourceId);
  return { ok: true };
});

// ───────────────────────── 出清与结果 ─────────────────────────
app.post<{ Body: { force?: boolean } }>('/api/run/spot', async (req) => {
  requireHuman(req);
  if (!game.baseResult) throw new RuleError([{ code: 'SESSION_NOT_OPEN', message: '请先完成基荷出清' }]);
  const pending = pendingHumans(game, 'DA');
  if (pending.length > 0 && !req.body?.force) {
    return { ok: false, pending, message: `等待 ${pending.join('、')} 完成日前申报（可强制出清）` };
  }
  runDay(game);
  return jsonSafe({ ok: true, summary: summarize() });
});

app.get('/api/results', async (req) => {
  const h = requireHuman(req);
  if (!game.day) return { ready: false };
  const day = game.day;
  const myBills = day.settlement.bills.filter((b) => myResourcesOf(h).includes(b.resourceId));
  const rankList = h.role === 'GEN' ? day.ranking.gens : day.ranking.loads;
  const mine = rankList.find((x) => x.teamId === h.teamId);
  const marketNet = myBills.reduce((s, b) => s + b.totals.marketNetCents, 0n);

  return jsonSafe({
    ready: true,
    summary: {
      ...summarize(),
      my: {
        role: h.role,
        teamId: h.teamId,
        name: h.name,
        bills: myBills.length,
        marketNetCents: marketNet,
        rank: rankList.findIndex((x) => x.teamId === h.teamId) + 1,
        total: rankList.length,
        teamProfitCents: h.role === 'GEN' ? ((mine as { profitCents: bigint } | undefined)?.profitCents ?? 0n) : null,
        teamAvgPriceYuan: h.role === 'RET' ? ((mine as { avgPriceYuan: number } | undefined)?.avgPriceYuan ?? 0) : null,
      },
      leaderboard: rankList.slice(0, 10).map((x) => ({
        teamId: x.teamId,
        owner: (x as { owner?: string }).owner ?? null,
        rank: x.rank,
        value: 'profitCents' in x ? Number(x.profitCents) : Number(x.avgPriceYuan),
      })),
    },
    news: day.rt.intervals.map((iv) => ({
      index: iv.index,
      loadMw: iv.loadMw,
      nodePriceC: iv.nodePriceC,
      uniformPriceC: iv.uniformPriceC,
      congested: iv.congested,
      output: Object.fromEntries(Object.entries(iv.outputMw).filter(([id]) => myResourcesOf(h).includes(id))),
    })),
    bills: myBills,
  });
});

app.get('/api/params', async (req) => {
  const h = requireHuman(req);
  return jsonSafe({
    resources: RESOURCES,
    tech: UNIT_TECH,
    myCostAnchor: myResourcesOf(h)
      .filter((id) => !id.startsWith('负荷'))
      .map((id) => {
        const kind = id.startsWith('煤机') ? 'COAL' : 'GAS';
        return {
          resourceId: id,
          points: [0, 0.25, 0.5, 0.75, 1].map((f) => {
            const mw = UNIT_TECH[kind].minMw + (UNIT_TECH[kind].maxMw - UNIT_TECH[kind].minMw) * f;
            return { mw: Math.round(mw), marginal: Math.round(marginalCostYuanPerMwh(kind, mw) * 10) / 10 };
          }),
        };
      }),
  });
});

// ───────────────────────── 静态资源 ─────────────────────────
await app.register(fastifyStatic, { root: join(__dirname, '..', 'public'), prefix: '/' });

const port = Number(process.env.PORT ?? 5178);
const host = process.env.HOST ?? '127.0.0.1';
await app.listen({ port, host });
console.log(`pt-sim 练习台已启动：http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);

void TEAMS_PER_SIDE;
void loadId;
