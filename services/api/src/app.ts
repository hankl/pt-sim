import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import { Readable } from 'node:stream';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { assignTeams, botRollingPriceRange, checkBotRollingPriceRange, loadGameConfig, saveGameConfig, type GameConfig, type UserConfig } from './config.js';
import { Auth } from './auth.js';
import { ChatStore } from './chatStore.js';
import { buildChatPrompt, type ChatAgent } from './chatContext.js';
import { buildSessionSnapshot } from './sessionSnapshot.js';
import { SessionStore, type StoredSession } from './sessionStore.js';
import {
  INTERVALS,
  advanceRollingBots,
  createGame,
  markSubmitted,
  deserializeGame,
  myTrades,
  pendingHumans,
  serializeGame,
  type SerializedGame,
  perLoadRtMwh,
  roleOptions,
  baseDeclarationsForClearing,
  runBase,
  runDay,
  runRolling,
  switchRole,
  type Game,
  type Human,
} from './game.js';

export interface AppState {
  cfg: GameConfig;
  auth: Auth;
  game: Game;
  /** AI 对话落库；测试默认使用内存库 */
  chatStore: ChatStore;
  /** 场次历史快照落库；测试默认使用内存库 */
  sessionStore: SessionStore;
  /** 可在测试中注入；缺省时首轮聊天才懒加载 pi coding agent SDK */
  chat?: ChatAgent;
}

export interface BuildAppOptions {
  /** 应用挂载前缀；默认 /ptsim，传空字符串表示挂在根路径 */
  basePath?: string;
}

export const DEFAULT_BASE_PATH = '/ptsim';

/** 统一成 /xxx 形式；空串或 / 表示根路径 */
export function normalizeBasePath(raw: string | undefined): string {
  const v = (raw ?? DEFAULT_BASE_PATH).trim();
  if (!v || v === '/') return '';
  return `/${v.replace(/^\/+|\/+$/g, '')}`;
}

/** 把 /ptsim/api/x 重写成 /api/x；同时兼容 nginx 去掉前缀的转发方式 */
export function stripBasePath(url: string, basePath: string): string {
  if (!basePath) return url;
  if (url === basePath) return '/';
  if (url.startsWith(`${basePath}/`)) return url.slice(basePath.length);
  if (url.startsWith(`${basePath}?`)) return `/${url.slice(basePath.length)}`;
  return url;
}

function safeAiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw
    .replace(/sk-[A-Za-z0-9_-]+/g, '***')
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim();
  return `AI 服务暂时不可用：${cleaned.slice(0, 240) || '未知错误'}`;
}

/** 用配置装配一场可注入测试的服务端状态（不监听端口） */
export function createAppState(
  cfg: GameConfig,
  options: { chatStore?: ChatStore; sessionStore?: SessionStore } = {},
): AppState {
  const state: AppState = {
    cfg,
    auth: new Auth(cfg.users.map((u) => ({ name: u.name, password: u.password ?? cfg.defaultPassword }))),
    chatStore: options.chatStore ?? new ChatStore({ path: ':memory:' }),
    sessionStore: options.sessionStore ?? new SessionStore({ path: ':memory:' }),
    game: createGame(cfg),
  };

  // 服务重启 → 自动接回上一场（同一份配置 + 同一 token 密钥下），
  // 避免刷新浏览器/重启进程后账单与成交凭空消失。
  try {
    const live = state.sessionStore.loadLive<SerializedGame>();
    if (live && live.version === 1) {
      if (JSON.stringify(live.cfg) === JSON.stringify(cfg)) {
        state.game = deserializeGame(live);
      } else if (process.env.NODE_ENV !== 'test') {
        console.warn('[session] 账号/参数配置已变化，忽略上一场实时状态，重开一场');
      }
    }
  } catch (err) {
    if (process.env.NODE_ENV !== 'test') console.error('[session] 恢复实时场次失败:', err);
  }
  return state;
}

function jsonSafe<T>(v: T): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x)));
}

function tokenOf(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
}

export function buildApp(state: AppState, options: BuildAppOptions = {}): FastifyInstance {
  const basePath = normalizeBasePath(options.basePath ?? process.env.PT_BASE_PATH);
  const fastifyOptions: FastifyServerOptions = { logger: false };
  if (basePath) fastifyOptions.rewriteUrl = (req) => stripBasePath(req.url ?? '/', basePath);
  const app = Fastify(fastifyOptions);

  // ───────────────────────── 工具 ─────────────────────────
  function requireHuman(req: FastifyRequest): Human {
    const name = state.auth.whoami(tokenOf(req));
    const human = state.game.humans.find((h) => h.name === name);
    if (!human) throw new RuleError([{ code: 'SESSION_NOT_OPEN', message: '未登录或会话已失效' }]);
    return human;
  }

  function myResourcesOf(h: Human): string[] {
    return h.resources;
  }

  async function getChat(): Promise<ChatAgent> {
    if (!state.chat) {
      const { createPiChatAgent } = await import('./piChat.js');
      state.chat = createPiChatAgent(state.chatStore);
    }
    return state.chat;
  }

  /** 聊天落库失败不应影响交易主流程，只记日志；重启后最多丢失当轮文本 */
  function remember(account: string, role: 'user' | 'assistant', content: string): void {
    try {
      state.chatStore.add(account, role, content);
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') console.error('[chat] persist failed:', err);
    }
  }

  function forget(account: string): void {
    try {
      state.chatStore.clear(account);
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') console.error('[chat] clear failed:', err);
    }
  }

  function assertRollingOpen(): void {
    if (state.game.phase !== 'ROLLING') {
      throw new RuleError([{ code: 'PHASE_INVALID', message: '滚动撮合已收盘，请进入日前申报' }]);
    }
  }

  /** 把当前场次快照写入历史库；失败不影响交易主流程 */
  function rememberSession(): void {
    try {
      state.sessionStore.save(buildSessionSnapshot(state.game));
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') console.error('[session] persist failed:', err);
    }
    rememberLive();
  }

  /** 只刷新实时状态，不写历史快照；机器人分批进场时使用 */
  function rememberLive(): void {
    try {
      // 完整实时状态：重启后可接着上一场继续（含盘口、挂单、冷却、账单与机器人队列）
      state.sessionStore.saveLive(serializeGame(state.game));
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') console.error('[session] persist live failed:', err);
    }
  }

  /**
   * 每个请求到达时先补执行已到点的机器人动作，保证页面看到的盘口与真实时间一致。
   * 无请求时的持续推进由下面的定时器负责。
   */
  app.addHook('preHandler', async () => {
    if (state.game.phase !== 'ROLLING') return;
    if (advanceRollingBots(state.game, Date.now()) > 0) rememberLive();
  });

  if (process.env.NODE_ENV !== 'test') {
    const botTimer = setInterval(() => {
      if (state.game.phase !== 'ROLLING') return;
      if (advanceRollingBots(state.game, Date.now()) > 0) rememberLive();
    }, 1_000);
    botTimer.unref();
    app.addHook('onClose', async () => clearInterval(botTimer));
  }

  function summarize() {
    if (!state.game.day) return null;
    const rt = state.game.day.rt.intervals;
    const da = state.game.day.da.intervals;
    const range = (xs: number[]) => [Math.min(...xs), Math.max(...xs)];
    return {
      daUniform: range(da.map((i) => i.uniformPriceC)),
      rtUniform: range(rt.map((i) => i.uniformPriceC)),
      congestedIntervals: rt.filter((i) => i.congested).length,
      startups: Object.entries(state.game.day.da.startups)
        .filter(([, n]) => n > 0)
        .map(([id, n]) => ({ id, n })),
      checks: state.game.day.rt.checks,
      balanced: state.game.day.settlement.checks.balanced,
      pools: state.game.day.settlement.pools,
      benchmarks: state.game.day.settlement.benchmarks,
    };
  }

  /** 应用新配置：重建账号表与整场状态（市场状态在内存里，等同于重开一场） */
  function applyConfig(next: GameConfig): void {
    assignTeams(next); // 容量校验，失败时抛错且不改动当前状态
    state.cfg = next;
    state.auth = new Auth(
      next.users.map((u) => ({ name: u.name, password: u.password ?? next.defaultPassword })),
    );
    state.game = createGame(next);
    state.chatStore.clearAll();
    state.chat?.dispose();
    rememberSession();
  }

  function settingsView() {
    const assigned = assignTeams(state.cfg);
    const botPrice = botRollingPriceRange(state.cfg);
    return {
      totalTeams: state.cfg.totalTeams,
      genTeams: state.cfg.genTeams,
      retTeams: state.cfg.retTeams,
      defaultPassword: state.cfg.defaultPassword,
      botRollingPriceMin: botPrice.min,
      botRollingPriceMax: botPrice.max,
      sessionName: state.game.name,
      realUsers: assigned.length,
      agents: Math.max(0, state.cfg.totalTeams - assigned.length),
      phase: state.game.phase,
      envOverride: Boolean(process.env.PT_USERS),
      users: assigned.map((u) => ({
        name: u.name,
        role: u.role,
        team: u.team,
        customPassword: Boolean(u.password && u.password !== state.cfg.defaultPassword),
      })),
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

  // 服务启动时先落一份当前场次，确保查询页能看到正在进行的场次
  rememberSession();

  // ───────────────────────── 认证 ─────────────────────────
  app.post<{ Body: { username: string; password: string } }>('/api/login', async (req, reply) => {
    const { username, password } = req.body ?? ({} as { username: string; password: string });
    const token = state.auth.login(username, password);
    if (!token) {
      reply.status(401).send({ error: 'BAD_CREDENTIALS', message: '账号或口令不正确' });
      return;
    }
    const human = state.game.humans.find((h) => h.name === username)!;
    return { token, user: jsonSafe(human) };
  });

  app.post('/api/logout', async () => ({ ok: true }));

  app.get('/api/me', async (req) => {
    const name = state.auth.whoami(tokenOf(req));
    const human = state.game.humans.find((h) => h.name === name);
    if (!human) return { authenticated: false, accounts: state.auth.list() };
    return jsonSafe({ authenticated: true, user: human, accounts: state.auth.list() });
  });

  // ───────────────────────── 场次 ─────────────────────────
  app.get('/api/session', async (req) => {
    const h = requireHuman(req);
    return jsonSafe({
      name: state.game.name,
      createdAt: new Date(state.game.createdAt).toISOString(),
      phase: state.game.phase,
      myTeamId: h.teamId,
      role: h.role,
      myResources: myResourcesOf(h),
      roles: roleOptions(state.game, h),
      baseCleared: !!state.game.baseResult,
      dayReady: !!state.game.day,
      basePrice: state.game.baseResult?.priceC ?? null,
      baseVolume: state.game.baseResult?.volume ?? null,
      pendingBase: pendingHumans(state.game, 'BASE'),
      pendingDa: pendingHumans(state.game, 'DA'),
      humans: state.game.humans.map((x) => ({ name: x.name, teamId: x.teamId, role: x.role, resources: x.resources })),
      teams: state.game.teams.length,
    });
  });

  /** 切换当前账号的发电 / 售电角色（不重开市场，只更换占用队伍） */
  app.post<{ Body: { role?: string } }>('/api/session', async (req) => {
    const h = requireHuman(req);
    const result = switchRole(state.game, h.name, String(req.body?.role ?? ''));
    if (!result.ok) return result;
    // 角色变了，之前的策略对话可能引用旧角色；清空该账号的历史对话
    forget(h.name);
    if (state.chat) await state.chat.reset(h.name);
    rememberSession();
    return jsonSafe({
      ok: true,
      role: result.human.role,
      teamId: result.human.teamId,
      myResources: result.human.resources,
    });
  });

  app.post('/api/game/reset', async (req) => {
    requireHuman(req);
    state.game = createGame(state.cfg);
    state.chatStore.clearAll();
    state.chat?.dispose();
    rememberSession();
    return { ok: true, gameId: state.game.id, name: state.game.name };
  });

  // ───────────────────────── 场次历史 ─────────────────────────
  function sessionListItem(s: StoredSession) {
    const snap = s.snapshot;
    return {
      id: s.id,
      name: s.name,
      createdAt: new Date(s.createdAt).toISOString(),
      updatedAt: new Date(s.updatedAt).toISOString(),
      phase: s.phase,
      current: s.id === state.game.id,
      teams: snap.teams,
      humans: snap.humans.length,
      base: snap.base ? { volume: snap.base.volume, priceC: snap.base.priceC } : null,
      spot: snap.spot
        ? {
            daUniformC: snap.spot.daUniformC,
            rtUniformC: snap.spot.rtUniformC,
            congestedIntervals: snap.spot.congestedIntervals,
            balanced: snap.spot.balanced,
          }
        : null,
    };
  }

  app.get<{ Querystring: { limit?: string } }>('/api/sessions', async (req) => {
    requireHuman(req);
    const raw = Number(req.query.limit ?? 100);
    const limit = Number.isFinite(raw) ? Math.min(500, Math.max(1, Math.trunc(raw))) : 100;
    return jsonSafe({ sessions: state.sessionStore.list(limit).map(sessionListItem) });
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (req, reply) => {
    requireHuman(req);
    const found = state.sessionStore.get(req.params.id);
    if (!found) return reply.status(404).send({ error: 'NOT_FOUND', message: '场次不存在' });
    return jsonSafe({ current: found.id === state.game.id, session: found.snapshot });
  });

  // ───────────────────────── 设置（真实用户 / 机器人） ─────────────────────────
  const NAME_RE = /^[\w\u4e00-\u9fa5.@-]{1,32}$/;

  app.get('/api/settings', async (req) => {
    requireHuman(req);
    return settingsView();
  });

  app.put<{
    Body: {
      users?: Array<{ name?: string; role?: string; password?: string | null }>;
      defaultPassword?: string;
      botRollingPriceMin?: number;
      botRollingPriceMax?: number;
    };
  }>(
    '/api/settings',
    async (req) => {
      requireHuman(req);
      const me = state.auth.whoami(tokenOf(req))!;
      const body = req.body ?? {};
      const rawUsers = Array.isArray(body.users) ? body.users : [];
      const violations: Array<{ code: string; message: string }> = [];

      const defaultPassword = (body.defaultPassword ?? state.cfg.defaultPassword).trim();
      if (defaultPassword.length < 4) violations.push({ code: 'PASSWORD_TOO_SHORT', message: '统一口令至少 4 位' });

      const currentRange = botRollingPriceRange(state.cfg);
      const priceRange = checkBotRollingPriceRange(
        body.botRollingPriceMin ?? currentRange.min,
        body.botRollingPriceMax ?? currentRange.max,
      );
      violations.push(...priceRange.violations);

      const users: UserConfig[] = [];
      const seen = new Set<string>();
      const prevPassword = new Map(state.cfg.users.map((u) => [u.name, u.password] as const));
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
      if (users.length > state.cfg.totalTeams) {
        violations.push({ code: 'TOO_MANY_USERS', message: `真实用户 ${users.length} 个，超过总主体 ${state.cfg.totalTeams} 个` });
      }
      const genCount = users.filter((u) => u.role === 'GEN').length;
      const retCount = users.filter((u) => u.role === 'RET').length;
      if (genCount > state.cfg.genTeams) violations.push({ code: 'GEN_FULL', message: `发电商 ${genCount} 个，超过 ${state.cfg.genTeams} 支队伍` });
      if (retCount > state.cfg.retTeams) violations.push({ code: 'RET_FULL', message: `售电商 ${retCount} 个，超过 ${state.cfg.retTeams} 支队伍` });
      if (violations.length > 0) return { ok: false, violations };

      const next: GameConfig = {
        ...state.cfg,
        defaultPassword,
        users,
        botRollingPriceMin: priceRange.min,
        botRollingPriceMax: priceRange.max,
      };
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

  // ───────────────────────── AI 交易顾问 ─────────────────────────
  /** 恢复当前账号已落库的历史对话（页面刷新 / 服务重启后使用） */
  app.get<{ Querystring: { limit?: string } }>('/api/chat/history', async (req) => {
    const h = requireHuman(req);
    const raw = Number(req.query.limit ?? 200);
    const limit = Number.isFinite(raw) ? Math.min(500, Math.max(1, Math.trunc(raw))) : 200;
    return jsonSafe({ messages: state.chatStore.list(h.name, limit) });
  });

  app.post<{ Body: { message?: string; reset?: boolean } }>('/api/chat', async (req) => {
    const h = requireHuman(req);

    if (req.body?.reset) {
      forget(h.name);
      const chat = await getChat();
      await chat.reset(h.name);
      return { ok: true, reset: true };
    }

    const message = String(req.body?.message ?? '').trim();
    if (!message) {
      return { ok: false, violations: [{ code: 'CHAT_EMPTY', message: '请输入要咨询的问题' }] };
    }
    if (message.length > 4000) {
      return { ok: false, violations: [{ code: 'CHAT_TOO_LONG', message: '问题过长，请控制在 4000 字以内' }] };
    }

    remember(h.name, 'user', message);
    const chat = await getChat();
    try {
      const reply = await chat.ask(h.name, buildChatPrompt(state.game, h, message), message);
      remember(h.name, 'assistant', reply);
      return { ok: true, reply };
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') console.error('[ai] chat failed:', err);
      return { ok: false, violations: [{ code: 'AI_ERROR', message: safeAiError(err) }] };
    }
  });

  /** SSE 流式聊天：thinking / answer 分开推送，最后 done 带完整回复 */
  app.post<{ Body: { message?: string } }>('/api/chat/stream', async (req, reply) => {
    const h = requireHuman(req);
    const message = String(req.body?.message ?? '').trim();
    if (!message) {
      return reply.status(400).send({ ok: false, violations: [{ code: 'CHAT_EMPTY', message: '请输入要咨询的问题' }] });
    }
    if (message.length > 4000) {
      return reply.status(400).send({ ok: false, violations: [{ code: 'CHAT_TOO_LONG', message: '问题过长，请控制在 4000 字以内' }] });
    }

    const chat = await getChat();
    remember(h.name, 'user', message);
    const abortController = new AbortController();
    const sse = new Readable({ read() {} });
    let closed = false;
    const writeEvent = (event: string, data: unknown) => {
      if (closed) return;
      sse.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    reply.raw.on('close', () => {
      if (!closed) {
        closed = true;
        abortController.abort();
      }
    });
    reply
      .header('Content-Type', 'text/event-stream; charset=utf-8')
      .header('Cache-Control', 'no-cache, no-transform')
      .header('Connection', 'keep-alive')
      .header('X-Accel-Buffering', 'no')
      .send(sse);

    // 先让 Fastify 把响应流接到 socket，避免模型极快返回时首包被吞掉
    await new Promise<void>((resolve) => setImmediate(resolve));

    const ping = setInterval(() => {
      if (!closed) sse.push(': ping\n\n');
    }, 15_000);

    try {
      const prompt = buildChatPrompt(state.game, h, message);
      let final = '';
      if (chat.stream) {
        final = await chat.stream(
          h.name,
          prompt,
          message,
          (event) => writeEvent(event.type, { delta: event.delta }),
          abortController.signal,
        );
      } else {
        final = await chat.ask(h.name, prompt, message);
        writeEvent('answer', { delta: final });
      }
      if (!final) throw new Error('AI 未返回内容');
      remember(h.name, 'assistant', final);
      writeEvent('done', { reply: final });
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') console.error('[ai] stream failed:', err);
      writeEvent('error', { message: safeAiError(err) });
    } finally {
      clearInterval(ping);
      closed = true;
      sse.push(null);
    }
  });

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
        declared: state.game.declarations.get(id),
        submitted: state.game.submitted.has(`BASE:${id}`),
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
      state.game.declarations.set(resourceId, decl);
      markSubmitted(state.game, 'BASE', resourceId);
      rememberSession();
      return { ok: true };
    },
  );

  app.post('/api/base/preview', async (req) => {
    const h = requireHuman(req);
    const { clearBaseAuction } = await import('@pt/engine');
    const declarations = baseDeclarationsForClearing(state.game);
    const quota: Record<string, number> = {};
    for (const d of declarations) {
      quota[d.resourceId] = d.resourceId.startsWith('煤机')
        ? RESOURCES.COAL.dayQuotaMwh
        : d.resourceId.startsWith('燃机')
          ? RESOURCES.GAS.dayQuotaMwh
          : RESOURCES.LOAD.dayQuotaMwh;
    }
    const r = clearBaseAuction({ declarations, quotaRemainingMwh: quota });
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
    if (state.game.phase !== 'BASE') throw new RuleError([{ code: 'PHASE_INVALID', message: '基荷场次已结束' }]);
    const pending = pendingHumans(state.game, 'BASE');
    if (pending.length > 0 && !req.body?.force) {
      return { ok: false, pending, message: `等待 ${pending.join('、')} 完成申报（可强制出清）` };
    }
    const r = runBase(state.game);
    rememberSession();
    return jsonSafe({
      ok: true,
      volume: r.volume,
      priceC: r.priceC,
      mine: r.fills.filter((f) => myResourcesOf(h).includes(f.resourceId)),
    });
  });

  // ───────────────────────── 滚动 ─────────────────────────
  /** 滚动撮合出清：撤销未成交挂单、关闭盘口并进入日前申报 */
  app.post('/api/run/rolling', async (req) => {
    const h = requireHuman(req);
    if (state.game.phase === 'BASE') {
      throw new RuleError([{ code: 'PHASE_INVALID', message: '请先完成基荷出清' }]);
    }
    if (state.game.phase === 'DONE') {
      throw new RuleError([{ code: 'PHASE_INVALID', message: '本场已结束，滚动撮合不可重复出清' }]);
    }
    const r = runRolling(state.game);
    rememberSession();
    const mine = r.trades.filter(
      (t) => myResourcesOf(h).includes(t.buyResourceId) || myResourcesOf(h).includes(t.sellResourceId),
    );
    return jsonSafe({
      ok: true,
      phase: state.game.phase,
      tradeCount: r.trades.length,
      volume: r.trades.reduce((sum, t) => sum + t.qty, 0),
      cancelledOrders: r.cancelledOrders,
      mine: mine.map((t) => ({
        blockNo: t.blockNo,
        buyResourceId: t.buyResourceId,
        sellResourceId: t.sellResourceId,
        qty: t.qty,
        priceC: t.priceC,
      })),
    });
  });

  app.get<{ Querystring: { block?: string } }>('/api/rolling/book', async (req) => {
    const h = requireHuman(req);
    const block = Number(req.query.block ?? 2);
    const depth = state.game.market.depth(block, 12);
    const schedule = state.game.botSchedule;
    const pendingBots = schedule?.jobs.length ?? 0;
    return jsonSafe({
      depth,
      trades: state.game.market.trades(block).slice(-12),
      mine: state.game.market.restingOrders({ teamId: h.teamId, blockNo: block }),
      direction: state.game.market.directionOf(h.teamId, block),
      // 机器人按心跳分批进场：前端据此提示“还有多少动作/下一批何时到”
      botPacing: {
        pending: pendingBots,
        nextArrivalSec: pendingBots > 0 ? Math.max(0, Math.ceil((schedule!.nextBeatAtMs - Date.now()) / 1000)) : 0,
      },
      // 换向冷却：按队、按标的独立计时（指南：180 秒）
      flipCooldown: {
        remainSec: state.game.market.flipCooldownRemainingSec(h.teamId, block, Date.now()),
        totalSec: state.game.market.flipCooldownSec,
      },
      quotas: myResourcesOf(h).map((id) => ({ resourceId: id, ...state.game.market.quota(id, block) })),
    });
  });

  app.post<{ Body: { resourceId: string; blockNo: number; priceX10: number; qty: number } }>(
    '/api/rolling/order',
    async (req) => {
      const h = requireHuman(req);
      assertRollingOpen();
      const { resourceId, blockNo, priceX10, qty } = req.body;
      if (!myResourcesOf(h).includes(resourceId)) throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: '不是你的资源' }]);
      const r = state.game.market.submit({ resourceId, blockNo, priceX10, qty, nowMs: Date.now() });
      rememberSession();
      return jsonSafe({ order: r.order, trades: r.trades });
    },
  );

  app.post<{ Body: { orderId: string } }>('/api/rolling/cancel', async (req) => {
    const h = requireHuman(req);
    assertRollingOpen();
    const order = state.game.market.order(req.body.orderId);
    if (!order || !myResourcesOf(h).includes(order.resourceId)) {
      throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: '不是你的挂单' }]);
    }
    const events = state.game.market.cancel(req.body.orderId, Date.now());
    rememberSession();
    return jsonSafe({ events });
  });

  app.post<{ Body: { blockNo: number } }>('/api/rolling/flip', async (req) => {
    const h = requireHuman(req);
    assertRollingOpen();
    const events = state.game.market.flipDirection(h.teamId, req.body.blockNo, Date.now());
    rememberSession();
    return jsonSafe({ events });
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
            declared: state.game.loadPoints.get(id)!,
            lower: perLoadRtMwh.map((v) => Math.round(v * 0.9 * 10) / 10),
            upper: perLoadRtMwh.map((v) => Math.round(v * 1.1 * 10) / 10),
            submitted: state.game.submitted.has(`DA:${id}`),
          };
        }
        const kind = id.startsWith('煤机') ? 'COAL' : 'GAS';
        return {
          resourceId: id,
          type: 'GEN',
          kind,
          tech: UNIT_TECH[kind],
          bid: state.game.genBids.get(id),
          submitted: state.game.submitted.has(`DA:${id}`),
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
      state.game.genBids.set(resourceId, bid);
      markSubmitted(state.game, 'DA', resourceId);
      rememberSession();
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
    state.game.loadPoints.set(resourceId, points.map((v) => Math.round(v * 10) / 10));
    markSubmitted(state.game, 'DA', resourceId);
    rememberSession();
    return { ok: true };
  });

  // ───────────────────────── 出清与结果 ─────────────────────────
  app.post<{ Body: { force?: boolean } }>('/api/run/spot', async (req) => {
    requireHuman(req);
    if (!state.game.baseResult) throw new RuleError([{ code: 'PHASE_INVALID', message: '请先完成基荷出清' }]);
    const pending = pendingHumans(state.game, 'DA');
    if (pending.length > 0 && !req.body?.force) {
      return { ok: false, pending, message: `等待 ${pending.join('、')} 完成日前申报（可强制出清）` };
    }
    runDay(state.game);
    rememberSession();
    return jsonSafe({ ok: true, summary: summarize() });
  });

  app.get('/api/my/trades', async (req) => {
    const h = requireHuman(req);
    return jsonSafe(myTrades(state.game, h));
  });

  app.get('/api/results', async (req) => {
    const h = requireHuman(req);
    if (!state.game.day) return { ready: false };
    const day = state.game.day;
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
      // 前端排行榜需要完整排名（summary.leaderboard 只有前 10，且字段已扁平化）
      ranking: day.ranking,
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

  return app;
}

/** 从环境变量 / 配置文件装配启动状态 */
export function createDefaultState(): AppState {
  const cfg = loadGameConfig();
  if (cfg.users.length === 0) {
    throw new Error('没有任何人类账号，请检查 config/game.json 或 PT_USERS');
  }
  const dataDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
  const chatDbPath = process.env.PT_CHAT_DB?.trim() || join(dataDir, 'chat.sqlite');
  const sessionDbPath = process.env.PT_SESSION_DB?.trim() || join(dataDir, 'sessions.sqlite');
  const state = createAppState(cfg, {
    chatStore: new ChatStore({ path: chatDbPath }),
    sessionStore: new SessionStore({ path: sessionDbPath }),
  });
  const humanCount = state.game.humans.length;
  console.log(
    `人类账号 ${humanCount} 个：${state.game.humans.map((h) => `${h.name}(${h.teamId})`).join('、')}；` +
      `机器人 ${state.game.teams.length - humanCount} 个；统一口令已配置（见 config/game.json 或 PT_PASSWORD）`,
  );
  console.log(`AI 对话库：${chatDbPath}`);
  console.log(`场次历史库：${sessionDbPath}`);
  if (state.game.phase !== 'BASE' || state.game.baseResult || state.game.day) {
    console.log(`已恢复上一场实时状态：${state.game.name}（${state.game.phase}）`);
  }
  return state;
}
