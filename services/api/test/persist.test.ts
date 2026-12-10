import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, createAppState } from '../src/app.js';
import { SessionStore } from '../src/sessionStore.js';
import { advanceRollingBots } from '../src/game.js';
import type { GameConfig } from '../src/config.js';

const PASSWORD = 'test-pass';
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const makeConfig = (users: GameConfig['users'] = [{ name: 'pc1', role: 'GEN' }]): GameConfig => ({
  totalTeams: 54,
  genTeams: 27,
  retTeams: 27,
  defaultPassword: PASSWORD,
  botAutoReady: true,
  users,
});

async function login(app: ReturnType<typeof buildApp>, name = 'pc1') {
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { username: name, password: PASSWORD } });
  expect(res.statusCode).toBe(200);
  return { authorization: `Bearer ${res.json().token}` };
}

/** 跑完基荷 → 滚动一单 → 现货，返回完成后的 app/state */
async function playToDone(cfg: GameConfig, store: SessionStore) {
  const state = createAppState(cfg, { sessionStore: store });
  const app = buildApp(state);
  const headers = await login(app);

  const mine = (await app.inject({ method: 'GET', url: '/api/base/my', headers })).json();
  for (const r of mine) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/base/declare',
      headers,
      payload: { resourceId: r.resourceId, segments: r.declared.segments },
    });
    expect(res.json().ok).toBe(true);
  }
  expect((await app.inject({ method: 'POST', url: '/api/run/base', headers, payload: {} })).json().ok).toBe(true);
  advanceRollingBots(state.game, Number.MAX_SAFE_INTEGER); // 测试中排空机器人分批进场队列

  const book = (await app.inject({ method: 'GET', url: '/api/rolling/book?block=2', headers })).json();
  if (book.depth.bestBidX10 !== null) {
    await app.inject({
      method: 'POST',
      url: '/api/rolling/order',
      headers,
      payload: { resourceId: '煤机1', blockNo: 2, priceX10: book.depth.bestBidX10, qty: 10 },
    });
  }

  const spot = await app.inject({ method: 'POST', url: '/api/run/spot', headers, payload: { force: true } });
  expect(spot.json().ok).toBe(true);
  return { state, app, headers };
}

describe('场次持久化 —— 刷新/重启后账单与成交不丢', () => {
  it('新进程用同一数据库启动时恢复上一场的 phase、账单、成交与盘口', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-sim-live-'));
    dirs.push(dir);
    const dbPath = join(dir, 'sessions.sqlite');
    const cfg = makeConfig();

    // 第一个“进程”
    const storeA = new SessionStore({ path: dbPath });
    const a = await playToDone(cfg, storeA);
    expect(a.state.game.phase).toBe('DONE');
    const basePrice = a.state.game.baseResult!.priceC;
    const tradeCount = a.state.game.market.trades().length;
    const billCents = a.state.game.day!.settlement.bills[0]!.totals.marketNetCents;
    storeA.close();

    // 第二个“进程”：全新内存对象，仅共享 SQLite
    const storeB = new SessionStore({ path: dbPath });
    const restoredState = createAppState(cfg, { sessionStore: storeB });
    expect(restoredState.game.phase).toBe('DONE');
    expect(restoredState.game.name).toBe(a.state.game.name);
    expect(restoredState.game.baseResult!.priceC).toBe(basePrice);
    expect(typeof restoredState.game.day!.settlement.bills[0]!.totals.marketNetCents).toBe('bigint');
    expect(restoredState.game.day!.settlement.bills[0]!.totals.marketNetCents).toBe(billCents);
    expect(restoredState.game.market.trades().length).toBe(tradeCount);

    const appB = buildApp(restoredState);
    const headers = await login(appB);

    const results = (await appB.inject({ method: 'GET', url: '/api/results', headers })).json();
    expect(results.ready).toBe(true);
    expect(results.bills).toHaveLength(2);

    const trades = (await appB.inject({ method: 'GET', url: '/api/my/trades', headers })).json();
    expect(trades.phase).toBe('DONE');
    expect(trades.base.fills).toHaveLength(2);
    expect(trades.spot.rows).toHaveLength(2);
    storeB.close();
  });

  it('账号配置变化时不恢复上一场，避免与新账号错位', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-sim-live-'));
    dirs.push(dir);
    const dbPath = join(dir, 'sessions.sqlite');

    const storeA = new SessionStore({ path: dbPath });
    const a = await playToDone(makeConfig(), storeA);
    expect(a.state.game.phase).toBe('DONE');
    storeA.close();

    const storeB = new SessionStore({ path: dbPath });
    const stateB = createAppState(makeConfig([{ name: 'pc2', role: 'RET' }]), { sessionStore: storeB });
    expect(stateB.game.phase).toBe('BASE');
    // 用 id 判断：场次名只精确到秒，同一秒内创建的新场次可能重名
    expect(stateB.game.id).not.toBe(a.state.game.id);
    storeB.close();
  });
});