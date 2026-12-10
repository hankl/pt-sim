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
  const app = buildApp(createAppState(makeConfig()));

  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username: 'pc1', password: PASSWORD },
  });
  expect(login.statusCode).toBe(200);
  const headers = { authorization: `Bearer ${login.json().token}` };

  const base = await app.inject({ method: 'POST', url: '/api/run/base', headers, payload: { force: true } });
  expect(base.json().ok).toBe(true);

  const book = (block: number) =>
    app.inject({ method: 'GET', url: `/api/rolling/book?block=${block}`, headers }).then((r) => r.json());

  const flip = (block: number) =>
    app.inject({ method: 'POST', url: '/api/rolling/flip', headers, payload: { blockNo: block } });

  return { book, flip };
}

describe('换向冷却 180 秒', () => {
  it('未换向时剩余 0 秒，接口返回 180 秒总时长', async () => {
    const s = await setup();
    const d = await s.book(2);
    expect(d.flipCooldown).toEqual({ remainSec: 0, totalSec: 180 });
  });

  it('换向后进入冷却，页面能拿到剩余秒数，冷却内再次换向被拒绝', async () => {
    const s = await setup();

    const first = await s.flip(2);
    expect(first.statusCode).toBe(200);
    expect(first.json().events.some((e: { type: string }) => e.type === 'DIRECTION_FLIPPED')).toBe(true);

    const d = await s.book(2);
    expect(d.flipCooldown.remainSec).toBeGreaterThan(175);
    expect(d.flipCooldown.remainSec).toBeLessThanOrEqual(180);
    expect(d.flipCooldown.totalSec).toBe(180);

    const second = await s.flip(2);
    expect(second.statusCode).toBe(400);
    expect(second.json().violations[0]).toMatchObject({ code: 'DIRECTION_LOCKED' });
    expect(second.json().violations[0].message).toMatch(/换向冷却中，剩余 \d+ 秒/);
  });

  it('冷却按标的独立计时，其他标的仍可换向', async () => {
    const s = await setup();
    expect((await s.flip(2)).statusCode).toBe(200);
    expect((await s.book(3)).flipCooldown.remainSec).toBe(0);
    expect((await s.flip(3)).statusCode).toBe(200);
  });
});