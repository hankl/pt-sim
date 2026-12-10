import { describe, expect, it } from 'vitest';
import { buildApp, createAppState } from '../src/app.js';
import type { GameConfig } from '../src/config.js';

const PASSWORD = 'test-pass';

const makeConfig = (): GameConfig => ({
  totalTeams: 54,
  genTeams: 27,
  retTeams: 27,
  defaultPassword: PASSWORD,
  botAutoReady: true,
  users: [
    { name: 'pc1', role: 'GEN' },
    { name: 'pc2', role: 'RET' },
  ],
});

async function setup() {
  const app = buildApp(createAppState(makeConfig()));
  const headers = async (name: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/login', payload: { username: name, password: PASSWORD } });
    expect(res.statusCode).toBe(200);
    return { authorization: `Bearer ${res.json().token}` };
  };
  return { app, pc1: await headers('pc1'), pc2: await headers('pc2') };
}

describe('多人场次 —— 一个玩家出清后其他玩家的 /api/session 立即反映新阶段', () => {
  it('基荷、滚动、现货依次推进，另一账号轮询即可看到', async () => {
    const { app, pc1, pc2 } = await setup();

    const sessionOf = (headers: Record<string, string>) =>
      app.inject({ method: 'GET', url: '/api/session', headers }).then((r) => r.json());

    expect((await sessionOf(pc2)).phase).toBe('BASE');

    // pc1 强制出清基荷（pc2 尚未申报）
    const base = await app.inject({ method: 'POST', url: '/api/run/base', headers: pc1, payload: { force: true } });
    expect(base.json().ok).toBe(true);

    const afterBase = await sessionOf(pc2);
    expect(afterBase.phase).toBe('ROLLING');
    expect(afterBase.baseCleared).toBe(true);
    expect(afterBase.basePrice).toBe(base.json().priceC);
    // 其他玩家的滚动盘口已经就位
    const book = await app.inject({ method: 'GET', url: '/api/rolling/book?block=2', headers: pc2 });
    expect(book.statusCode).toBe(200);

    // pc2 收盘滚动
    const close = await app.inject({ method: 'POST', url: '/api/run/rolling', headers: pc2, payload: {} });
    expect(close.json().ok).toBe(true);
    expect((await sessionOf(pc1)).phase).toBe('DA');

    // pc1 出清现货
    const spot = await app.inject({ method: 'POST', url: '/api/run/spot', headers: pc1, payload: { force: true } });
    expect(spot.json().ok).toBe(true);

    const done = await sessionOf(pc2);
    expect(done.phase).toBe('DONE');
    expect(done.dayReady).toBe(true);
    // 另一个账号的结算结果同样可查
    const results = await app.inject({ method: 'GET', url: '/api/results', headers: pc2 });
    expect(results.json().ready).toBe(true);
  });
});