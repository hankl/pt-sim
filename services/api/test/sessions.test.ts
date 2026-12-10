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
  return { state, app, headers };
}

describe('场次查询 —— /api/sessions', () => {
  it('列表接口返回当前场次，limit 生效', async () => {
    const { state, app, headers } = await setup();

    const res = await app.inject({ method: 'GET', url: '/api/sessions?limit=200', headers });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sessions.length).toBeGreaterThanOrEqual(1);
    const current = body.sessions.find((s: { current: boolean }) => s.current);
    expect(current).toBeTruthy();
    expect(current.id).toBe(state.game.id);
    expect(current.name).toBe(state.game.name);
    expect(current.phase).toBe('BASE');
  });

  it('详情接口返回该场次的完整快照；出清后会更新', async () => {
    const { state, app, headers } = await setup();

    const list = (await app.inject({ method: 'GET', url: '/api/sessions?limit=200', headers })).json();
    const id = list.sessions[0].id;

    const before = await app.inject({ method: 'GET', url: `/api/sessions/${encodeURIComponent(id)}`, headers });
    expect(before.statusCode).toBe(200);
    expect(before.json().current).toBe(true);
    expect(before.json().session.id).toBe(state.game.id);
    expect(before.json().session.base).toBeNull();

    // 基荷出清推进后，历史快照同步更新
    for (const r of (await app.inject({ method: 'GET', url: '/api/base/my', headers })).json()) {
      await app.inject({
        method: 'POST',
        url: '/api/base/declare',
        headers,
        payload: { resourceId: r.resourceId, segments: r.declared.segments },
      });
    }
    await app.inject({ method: 'POST', url: '/api/run/base', headers, payload: {} });

    const after = await app.inject({ method: 'GET', url: `/api/sessions/${encodeURIComponent(id)}`, headers });
    expect(after.statusCode).toBe(200);
    const session = after.json().session;
    expect(session.phase).toBe('ROLLING');
    expect(session.base).not.toBeNull();
    expect(session.base.volume).toBeGreaterThan(0);
    expect(session.base.fills.length).toBeGreaterThan(0);
  });

  it('未登录访问返回 401；不存在的场次返回 404', async () => {
    const { app, headers } = await setup();

    const anon = await app.inject({ method: 'GET', url: '/api/sessions?limit=200' });
    expect(anon.statusCode).toBe(401);

    const missing = await app.inject({ method: 'GET', url: '/api/sessions/NOT-EXIST', headers });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe('NOT_FOUND');
  });
});