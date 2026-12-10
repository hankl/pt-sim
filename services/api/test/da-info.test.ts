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
  users: [{ name: 'pc1', role: 'RET' }],
});

async function login(app: ReturnType<typeof buildApp>) {
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'pc1', password: PASSWORD } });
  expect(res.statusCode).toBe(200);
  return { authorization: `Bearer ${res.json().token}` };
}

describe('现货申报 —— 冻结实时电量参考', () => {
  it('负荷资源返回 96 点冻结实时电量与可报上下界，供页面逐点展示', async () => {
    const app = buildApp(createAppState(makeConfig()));
    const headers = await login(app);

    const res = await app.inject({ method: 'GET', url: '/api/da/info', headers });
    expect(res.statusCode).toBe(200);
    const info = res.json();
    expect(info).toHaveLength(1);

    const load = info[0];
    expect(load.type).toBe('LOAD');
    expect(load.frozenRt).toHaveLength(96);
    expect(load.declared).toHaveLength(96);
    expect(load.lower).toHaveLength(96);
    expect(load.upper).toHaveLength(96);

    load.frozenRt.forEach((frozen: number, i: number) => {
      expect(frozen).toBeGreaterThan(0);
      expect(load.lower[i]).toBeCloseTo(frozen * 0.9, 0);
      expect(load.upper[i]).toBeCloseTo(frozen * 1.1, 0);
    });
  });
});