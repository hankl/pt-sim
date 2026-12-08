import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildApp, createAppState } from '../src/app.js';
import type { GameConfig } from '../src/config.js';

const PASSWORD = 'test-pass';

function makeConfig(): GameConfig {
  return {
    totalTeams: 60,
    genTeams: 30,
    retTeams: 30,
    defaultPassword: PASSWORD,
    botAutoReady: true,
    users: [{ name: 'pc1', role: 'GEN' }],
  };
}

async function login(app: ReturnType<typeof buildApp>, url = '/api/login'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url,
    payload: { username: 'pc1', password: PASSWORD },
  });
  expect(res.statusCode).toBe(200);
  return res.json().token as string;
}

describe('baseUrl /ptsim', () => {
  it('API 可以通过 /ptsim 前缀访问', async () => {
    const app = buildApp(createAppState(makeConfig()));
    const token = await login(app, '/ptsim/api/login');
    const headers = { authorization: `Bearer ${token}` };

    const session = await app.inject({ method: 'GET', url: '/ptsim/api/session', headers });
    expect(session.statusCode).toBe(200);
    expect(session.json().myTeamId).toBe('GEN1');

    const base = await app.inject({ method: 'GET', url: '/ptsim/api/base/my', headers });
    expect(base.statusCode).toBe(200);
    expect(base.json()).toHaveLength(2);

    const book = await app.inject({ method: 'GET', url: '/ptsim/api/rolling/book?block=2', headers });
    expect(book.statusCode).toBe(200);
    expect(book.json().depth.blockNo).toBe(2);
  });

  it('不带前缀的访问保持兼容', async () => {
    const app = buildApp(createAppState(makeConfig()));
    const token = await login(app);
    const res = await app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().role).toBe('GEN');
  });

  it('basePath 可配置，且 /ptsim 前缀不会误匹配', async () => {
    const app = buildApp(createAppState(makeConfig()), { basePath: '/custom' });
    const token = await login(app, '/custom/api/login');
    const ok = await app.inject({
      method: 'GET',
      url: '/custom/api/session',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(ok.statusCode).toBe(200);

    const miss = await app.inject({ method: 'GET', url: '/ptsim/api/session' });
    expect(miss.statusCode).toBe(404);
  });

  it('静态页面使用 /ptsim 作为 base，资源引用为相对路径', () => {
    const index = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
    const loginPage = readFileSync(new URL('../public/login.html', import.meta.url), 'utf8');
    const settings = readFileSync(new URL('../public/settings.html', import.meta.url), 'utf8');
    const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

    for (const html of [index, loginPage, settings]) {
      expect(html).toContain('<base href="/ptsim/" />');
      expect(html).not.toContain('href="/style.css"');
    }
    expect(index).toContain('src="app.js"');
    expect(settings).toContain('src="settings.js"');
    expect(loginPage).toContain("fetch('api/me')");
    expect(loginPage).toContain("fetch('api/login'");
    expect(appJs).not.toContain("fetch(path");
    expect(appJs).toContain('document.baseURI');
  });
});