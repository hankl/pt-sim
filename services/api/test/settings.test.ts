import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp, createAppState } from '../src/app.js';
import { BOT_ROLLING_PRICE_MAX, BOT_ROLLING_PRICE_MIN } from '../src/botStrategy.js';
import { advanceRollingBots } from '../src/game.js';
import type { GameConfig } from '../src/config.js';

const PASSWORD = 'test-pass';
// 设置页保存会写回配置文件，测试指向临时文件，避免污染本地运行时配置
const CONFIG_PATH = join(mkdtempSync(join(tmpdir(), 'pt-settings-')), 'game.json');
process.env.PT_GAME_CONFIG = CONFIG_PATH;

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
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'pc1', password: PASSWORD } });
  expect(res.statusCode).toBe(200);
  const headers = { authorization: `Bearer ${res.json().token}` };
  const put = (payload: Record<string, unknown>) =>
    app.inject({ method: 'PUT', url: '/api/settings', headers, payload }).then((r) => r.json());
  return { app, headers, put, state };
}

const users = [{ name: 'pc1', role: 'GEN' }];

describe('比赛设置 —— 机器人滚动报价区间', () => {
  it('默认返回 200~800 元/MWh', async () => {
    const { app, headers } = await setup();
    const cfg = await app.inject({ method: 'GET', url: '/api/settings', headers }).then((r) => r.json());
    expect(cfg.botRollingPriceMin).toBe(BOT_ROLLING_PRICE_MIN);
    expect(cfg.botRollingPriceMax).toBe(BOT_ROLLING_PRICE_MAX);
  });

  it('超出引擎允许范围或下限大于上限时拒绝保存', async () => {
    const { put } = await setup();

    const tooLow = await put({ users, defaultPassword: PASSWORD, botRollingPriceMin: 50, botRollingPriceMax: 900 });
    expect(tooLow.ok).toBe(false);
    expect(tooLow.violations.map((v: { code: string }) => v.code)).toContain('BOT_PRICE_RANGE');

    const tooHigh = await put({ users, defaultPassword: PASSWORD, botRollingPriceMin: 100, botRollingPriceMax: 1_000 });
    expect(tooHigh.ok).toBe(false);
    expect(tooHigh.violations.map((v: { code: string }) => v.code)).toContain('BOT_PRICE_RANGE');

    const inverted = await put({ users, defaultPassword: PASSWORD, botRollingPriceMin: 600, botRollingPriceMax: 200 });
    expect(inverted.ok).toBe(false);
    expect(inverted.violations.map((v: { code: string }) => v.code)).toContain('BOT_PRICE_ORDER');
  });

  it('保存后写回配置文件，并用于新一场的机器人挂单', async () => {
    const { app, headers, put, state } = await setup();
    const saved = await put({ users, defaultPassword: PASSWORD, botRollingPriceMin: 200, botRollingPriceMax: 600 });
    expect(saved.ok).toBe(true);
    expect(saved.botRollingPriceMin).toBe(200);
    expect(saved.botRollingPriceMax).toBe(600);

    const file = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as Record<string, unknown>;
    expect(file.botRollingPriceMin).toBe(200);
    expect(file.botRollingPriceMax).toBe(600);

    const run = await app.inject({ method: 'POST', url: '/api/run/base', headers, payload: { force: true } });
    expect(run.json().ok).toBe(true);
    advanceRollingBots(state.game, Number.MAX_SAFE_INTEGER);
    for (const block of [0, 3, 5]) {
      const depth = await app.inject({ method: 'GET', url: `/api/rolling/book?block=${block}`, headers });
      const levels = [...depth.json().depth.bids, ...depth.json().depth.asks] as Array<{ priceX10: number }>;
      expect(levels.length).toBeGreaterThan(0);
      for (const l of levels) {
        expect(l.priceX10).toBeGreaterThanOrEqual(2_000);
        expect(l.priceX10).toBeLessThanOrEqual(6_000);
      }
    }
  });
});
