import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  DEFAULT_BIDS,
  RESOURCES,
  RuleError,
  UNIT_TECH,
  marginalCostYuanPerMwh,
  mwh,
  validateBaseDeclaration,
  validateGenBid,
  type Declaration,
  type GenBid,
} from '@pt/engine';
import {
  INTERVALS,
  TEAMS,
  createSession,
  loadId,
  perLoadRtMwh,
  runDay,
  startRolling,
  type Role,
  type SessionState,
} from './scenario.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = Fastify({ logger: false });

let session: SessionState = createSession('GEN');

/** bigint → number，便于 JSON 传输（金额单位：分） */
function jsonSafe<T>(v: T): unknown {
  return JSON.parse(
    JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x)),
  );
}

function quotaOf(resourceId: string): number {
  if (resourceId.startsWith('煤机')) return RESOURCES.COAL.dayQuotaMwh;
  if (resourceId.startsWith('燃机')) return RESOURCES.GAS.dayQuotaMwh;
  return RESOURCES.LOAD.dayQuotaMwh;
}

function defaultDeclaration(resourceId: string): Declaration {
  const q = quotaOf(resourceId);
  const isLoad = resourceId.startsWith('负荷');
  // 一个保底的默认申报：整容量一档
  return {
    resourceId,
    side: isLoad ? 'BUY' : 'SELL',
    segments: [{ qty: Math.round(q * 0.8), priceX10: isLoad ? 4_000 : 3_800 }],
  };
}

app.setErrorHandler((err, _req, reply) => {
  if (err instanceof RuleError) {
    reply.status(400).send({ error: 'RULE', violations: err.violations });
    return;
  }
  reply.status(500).send({ error: 'INTERNAL', message: (err as Error).message });
});

// ───────────────────────── 会话 ─────────────────────────

app.get('/api/session', async () => {
  const res = jsonSafe({
    role: session.role,
    phase: session.phase,
    myTeamId: session.myTeamId,
    myResources: session.myResources,
    baseCleared: !!session.baseResult,
    dayReady: !!session.day,
    basePrice: session.baseResult?.priceC ?? null,
    baseVolume: session.baseResult?.volume ?? null,
    params: { teams: TEAMS, intervals: INTERVALS },
  });
  return res;
});

app.post<{ Body: { role: Role } }>('/api/session', async (req) => {
  const role = req.body?.role === 'RET' ? 'RET' : 'GEN';
  session = createSession(role);
  return { ok: true, role };
});

// ───────────────────────── 中长期基荷 ─────────────────────────

app.get('/api/base/my', async () => {
  const out = session.myResources.map((id) => ({
    resourceId: id,
    side: id.startsWith('负荷') ? 'BUY' : 'SELL',
    quota: quotaOf(id),
    declared: session.declarations.get(id) ?? defaultDeclaration(id),
  }));
  return jsonSafe(out);
});

app.post<{ Body: { resourceId: string; segments: Array<{ qty: number; priceX10: number }> } }>(
  '/api/base/declare',
  async (req) => {
    const { resourceId, segments } = req.body;
    if (!session.myResources.includes(resourceId)) throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: '不是你的资源' }]);
    const expected = resourceId.startsWith('负荷') ? 'BUY' : 'SELL';
    const decl: Declaration = { resourceId, side: expected, segments };
    const violations = validateBaseDeclaration(decl, quotaOf(resourceId));
    if (violations.length > 0) return { ok: false, violations };
    session.declarations.set(resourceId, decl);
    return { ok: true };
  },
);

/** 只跑一次出清做预览（官方平台没有这个功能，练习专用） */
app.post('/api/base/preview', async () => {
  const { clearBaseAuction } = await import('@pt/engine');
  const quota: Record<string, number> = {};
  for (const d of session.declarations.values()) quota[d.resourceId] = quotaOf(d.resourceId);
  const r = clearBaseAuction({ declarations: [...session.declarations.values()], quotaRemainingMwh: quota });
  return jsonSafe({
    volume: r.volume,
    priceC: r.priceC,
    buyMarginalX10: r.buyMarginalX10,
    sellMarginalX10: r.sellMarginalX10,
    mine: r.fills.filter((f) => session.myResources.includes(f.resourceId)),
    marginal: r.marginal,
  });
});

app.post('/api/run/base', async () => {
  const { clearBaseAuction } = await import('@pt/engine');
  const quota: Record<string, number> = {};
  for (const d of session.declarations.values()) quota[d.resourceId] = quotaOf(d.resourceId);
  session.baseResult = clearBaseAuction({
    declarations: [...session.declarations.values()],
    quotaRemainingMwh: quota,
  });
  startRolling(session);
  return jsonSafe({
    volume: session.baseResult.volume,
    priceC: session.baseResult.priceC,
    mine: session.baseResult.fills.filter((f) => session.myResources.includes(f.resourceId)),
  });
});

// ───────────────────────── 滚动撮合 ─────────────────────────

app.get<{ Querystring: { block?: string } }>('/api/rolling/book', async (req) => {
  const block = Number(req.query.block ?? 2);
  const depth = session.market.depth(block, 12);
  const trades = session.market.trades(block).slice(-12);
  const mine = session.market.restingOrders({ teamId: session.myTeamId, blockNo: block });
  const quotas = session.myResources.map((id) => ({ resourceId: id, ...session.market.quota(id, block) }));
  return jsonSafe({
    depth,
    trades,
    mine,
    direction: session.market.directionOf(session.myTeamId, block),
    quotas,
  });
});

app.post<{ Body: { resourceId: string; blockNo: number; priceX10: number; qty: number } }>(
  '/api/rolling/order',
  async (req) => {
    const { resourceId, blockNo, priceX10, qty } = req.body;
    if (!session.myResources.includes(resourceId)) throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: '不是你的资源' }]);
    const r = session.market.submit({ resourceId, blockNo, priceX10, qty, nowMs: Date.now() });
    return jsonSafe({ order: r.order, trades: r.trades });
  },
);

app.post<{ Body: { orderId: string } }>('/api/rolling/cancel', async (req) => {
  const events = session.market.cancel(req.body.orderId, Date.now());
  return jsonSafe({ events });
});

app.post<{ Body: { blockNo: number } }>('/api/rolling/flip', async (req) => {
  const events = session.market.flipDirection(session.myTeamId, req.body.blockNo, Date.now());
  return jsonSafe({ events });
});

// ───────────────────────── 日前 ─────────────────────────

app.get('/api/da/info', async () => {
  const out = session.myResources.map((id) => {
    if (id.startsWith('负荷')) {
      const declared = session.loadPoints.get(id)!;
      return {
        resourceId: id,
        type: 'LOAD',
        frozenRt: perLoadRtMwh.map((v) => Math.round(v * 100) / 100),
        declared,
        lower: perLoadRtMwh.map((v) => Math.round(v * 0.9 * 10) / 10),
        upper: perLoadRtMwh.map((v) => Math.round(v * 1.1 * 10) / 10),
      };
    }
    const kind = id.startsWith('煤机') ? 'COAL' : 'GAS';
    return {
      resourceId: id,
      type: 'GEN',
      kind,
      tech: UNIT_TECH[kind],
      bid: session.genBids.get(id),
      costAnchor: [0, 0.25, 0.5, 0.75, 1].map((f) => {
        const mw = UNIT_TECH[kind].minMw + (UNIT_TECH[kind].maxMw - UNIT_TECH[kind].minMw) * f;
        return { mw: Math.round(mw), marginal: Math.round(marginalCostYuanPerMwh(kind, mw) * 10) / 10 };
      }),
    };
  });
  return jsonSafe(out);
});

app.post<{ Body: { resourceId: string; segments: Array<{ endMw: number; priceX10: number }> } }>(
  '/api/da/gen',
  async (req) => {
    const { resourceId, segments } = req.body;
    if (!session.myResources.includes(resourceId)) throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: '不是你的资源' }]);
    const kind = resourceId.startsWith('煤机') ? 'COAL' : 'GAS';
    const bid: GenBid = { unitId: resourceId, node: kind === 'COAL' ? 2 : 1, kind, segments };
    const violations = validateGenBid(bid);
    if (violations.length > 0) return { ok: false, violations };
    session.genBids.set(resourceId, bid);
    return { ok: true };
  },
);

app.post<{ Body: { resourceId: string; points: number[] } }>('/api/da/load', async (req) => {
  const { resourceId, points } = req.body;
  if (!session.myResources.includes(resourceId)) throw new RuleError([{ code: 'UNKNOWN_RESOURCE', message: '不是你的资源' }]);
  if (points.length !== INTERVALS) throw new RuleError([{ code: 'SEG_QTY_MIN', message: '须为 96 点' }]);
  const violations: Array<{ code: string; message: string; index?: number }> = [];
  points.forEach((v, i) => {
    const lo = perLoadRtMwh[i]! * 0.9;
    const hi = perLoadRtMwh[i]! * 1.1;
    if (v < lo - 1e-9 || v > hi + 1e-9) violations.push({ code: 'QUOTA_EXCEEDED', message: `第 ${i + 1} 点超界`, index: i });
  });
  if (violations.length > 0) return { ok: false, violations };
  session.loadPoints.set(resourceId, points.map((v) => Math.round(v * 10) / 10));
  return { ok: true };
});

// ───────────────────────── 出清与结果 ─────────────────────────

app.post('/api/run/spot', async () => {
  if (!session.baseResult) throw new RuleError([{ code: 'SESSION_NOT_OPEN', message: '请先完成基荷出清' }]);
  const day = runDay(session);
  return jsonSafe({ ok: true, summary: summarize(day) });
});

function summarize(day: ReturnType<typeof runDay>) {
  const rt = day.rt.intervals;
  const da = day.da.intervals;
  const priceRange = (xs: number[]) => [Math.min(...xs), Math.max(...xs)];
  return {
    daUniform: priceRange(da.map((i) => i.uniformPriceC)),
    rtUniform: priceRange(rt.map((i) => i.uniformPriceC)),
    congestedIntervals: rt.filter((i) => i.congested).length,
    startups: Object.entries(day.da.startups)
      .filter(([, n]) => n > 0)
      .map(([id, n]) => ({ id, n })),
    checks: day.rt.checks,
    balanced: day.settlement.checks.balanced,
    pools: day.settlement.pools,
    benchmarks: day.settlement.benchmarks,
    my: day.my,
  };
}

app.get('/api/results', async () => {
  if (!session.day) return { ready: false };
  const day = session.day;
  return jsonSafe({
    ready: true,
    summary: summarize(day),
    news: day.rt.intervals.map((iv) => ({
      index: iv.index,
      loadMw: iv.loadMw,
      nodePriceC: iv.nodePriceC,
      uniformPriceC: iv.uniformPriceC,
      congested: iv.congested,
      output: Object.fromEntries(Object.entries(iv.outputMw).filter(([id]) => session.myResources.includes(id))),
    })),
    ranking: day.ranking,
    bills: day.my.bills,
  });
});

app.get('/api/params', async () => ({
  resources: RESOURCES,
  tech: UNIT_TECH,
  defaultBids: DEFAULT_BIDS,
  myCostAnchor: session.myResources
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
}));

await app.register(fastifyStatic, { root: join(__dirname, '..', 'public'), prefix: '/' });

const port = Number(process.env.PORT ?? 5178);
const host = process.env.HOST ?? '127.0.0.1';
await app.listen({ port, host });
console.log(`pt-sim 练习台已启动：http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);

void mwh;
void loadId;
