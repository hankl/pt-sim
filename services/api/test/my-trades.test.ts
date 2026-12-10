import { describe, expect, it } from 'vitest';
import { buildApp, createAppState } from '../src/app.js';
import { advanceRollingBots } from '../src/game.js';
import type { GameConfig } from '../src/config.js';

const PASSWORD = 'test-pass';

const makeConfig = (): GameConfig => ({
  totalTeams: 60,
  genTeams: 30,
  retTeams: 30,
  defaultPassword: PASSWORD,
  botAutoReady: true,
  users: [{ name: 'pc1', role: 'GEN' }],
});

async function setup() {
  const state = createAppState(makeConfig());
  const app = buildApp(state);

  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: 'pc1', password: PASSWORD },
  });
  expect(login.statusCode).toBe(200);
  const headers = { authorization: `Bearer ${login.json().token}` };

  const get = async (url: string) => app.inject({ method: 'GET', url, headers }).then((r) => r.json());
  const post = async (url: string, payload: unknown) =>
    app.inject({ method: 'POST', url, headers, payload: payload as object }).then((r) => ({ status: r.statusCode, body: r.json() }));

  return { get, post, state };
}

describe('我的成交 —— 每个阶段出清后都能看到', () => {
  it('基荷 → 滚动 → 现货，三个阶段各自返回本人成交明细', async () => {
    const s = await setup();

    // 尚未出清：各阶段为空，但仍可安全查询
    const before = await s.get('/api/my/trades');
    expect(before.phase).toBe('BASE');
    expect(before.base).toBeNull();
    expect(before.rolling.trades).toEqual([]);
    expect(before.spot).toBeNull();

    // ① 提交本人申报并基荷出清
    const mine = await s.get('/api/base/my');
    for (const r of mine) {
      const ok = await s.post('/api/base/declare', { resourceId: r.resourceId, segments: r.declared.segments });
      expect(ok.body.ok).toBe(true);
    }
    const base = await s.post('/api/run/base', {});
    expect(base.body.ok).toBe(true);
    advanceRollingBots(s.state.game, Number.MAX_SAFE_INTEGER); // 测试中排空机器人分批进场队列

    const afterBase = await s.get('/api/my/trades');
    expect(afterBase.phase).toBe('ROLLING');
    expect(afterBase.base).not.toBeNull();
    expect(afterBase.base.priceC).toBe(base.body.priceC);
    expect(afterBase.base.fills.map((f: { resourceId: string }) => f.resourceId).sort()).toEqual(['煤机1', '燃机1'].sort());
    for (const f of afterBase.base.fills) {
      expect(f.qty).toBeGreaterThan(0);
      expect(f.priceC).toBe(base.body.priceC);
      expect(f.amountYuan).toBeCloseTo((f.qty * f.priceC) / 100, 2);
    }
    expect(afterBase.base.volumeMwh).toBe(afterBase.base.fills.reduce((n: number, f: { qty: number }) => n + f.qty, 0));
    expect(afterBase.spot).toBeNull();

    // ② 主动挂一单与机器人盘口成交，滚动阶段应能看到本人成交
    const book = await s.get('/api/rolling/book?block=2');
    expect(book.depth.bestBidX10).not.toBeNull();
    const order = await s.post('/api/rolling/order', {
      resourceId: '煤机1',
      blockNo: 2,
      priceX10: book.depth.bestBidX10,
      qty: 10,
    });
    expect(order.status).toBe(200);
    expect(order.body.trades.length).toBeGreaterThan(0);

    const afterRolling = await s.get('/api/my/trades');
    expect(afterRolling.rolling.trades.length).toBeGreaterThan(0);
    const t = afterRolling.rolling.trades[0];
    expect(t.resourceId).toBe('煤机1');
    expect(t.side).toBe('SELL');
    expect(t.qty).toBeGreaterThan(0);
    expect(afterRolling.rolling.volumeMwh).toBeGreaterThanOrEqual(10);

    // ③ 现货出清后，按资源给出日前/实时电量与结算均价
    const spot = await s.post('/api/run/spot', { force: true });
    expect(spot.body.ok).toBe(true);

    const done = await s.get('/api/my/trades');
    expect(done.phase).toBe('DONE');
    expect(done.spot).not.toBeNull();
    expect(done.spot.rows).toHaveLength(2);
    // 机器人日前画像差异化后，人类燃机不一定每天都被调度；只要求整体有出清电量
    expect(done.spot.daMwh).toBeGreaterThan(0);
    expect(done.spot.rtMwh).toBeGreaterThan(0);
    for (const r of done.spot.rows) {
      expect(r.daMwh).toBeGreaterThanOrEqual(0);
      expect(r.rtMwh).toBeGreaterThanOrEqual(0);
      if (r.daMwh > 0) expect(r.daAvgPriceC).toBeGreaterThan(0);
      if (r.rtMwh > 0) expect(r.rtAvgPriceC).toBeGreaterThan(0);
      expect(typeof r.daAmountYuan).toBe('number');
    }
    expect(done.spot.daMwh).toBeCloseTo(
      done.spot.rows.reduce((n: number, r: { daMwh: number }) => n + r.daMwh, 0),
      2,
    );
  });
});