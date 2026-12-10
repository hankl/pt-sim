import { describe, expect, it } from 'vitest';
import {
  BOT_ROLLING_BEAT_MAX_BOTS,
  BOT_ROLLING_BEAT_MAX_MS,
  BOT_ROLLING_BEAT_MIN_MS,
  BOT_ROLLING_OPEN_BUFFER_MAX_MS,
  BOT_ROLLING_OPEN_BUFFER_MIN_MS,
} from '../src/botStrategy.js';
import { createAppState } from '../src/app.js';
import {
  advanceRollingBots,
  deserializeGame,
  runBase,
  serializeGame,
  startRolling,
  type Game,
  type SerializedGame,
} from '../src/game.js';
import type { GameConfig } from '../src/config.js';

const makeConfig = (): GameConfig => ({
  totalTeams: 54,
  genTeams: 27,
  retTeams: 27,
  defaultPassword: 'test-pass',
  botAutoReady: true,
  users: [{ name: 'pc1', role: 'GEN' }],
});

function startGame(): { game: Game; beforeBase: number } {
  const state = createAppState(makeConfig());
  const beforeBase = Date.now();
  runBase(state.game);
  return { game: state.game, beforeBase };
}

/** 同一心跳时间到达的动作 */
function beatAt(game: Game, atMs: number) {
  return (game.botSchedule?.jobs ?? []).filter((j) => j.atMs === atMs);
}

describe('机器人滚动分批进场', () => {
  it('进入滚动阶段时不立刻灌单，先保留 5~10 秒缓冲期', () => {
    const { game, beforeBase } = startGame();
    const schedule = game.botSchedule!;

    expect(game.market.restingOrders()).toHaveLength(0);
    expect(game.market.trades()).toHaveLength(0);
    expect(schedule.jobs.length).toBeGreaterThan(0);

    const waitMs = schedule.nextBeatAtMs - beforeBase;
    expect(waitMs).toBeGreaterThanOrEqual(BOT_ROLLING_OPEN_BUFFER_MIN_MS);
    expect(waitMs).toBeLessThanOrEqual(BOT_ROLLING_OPEN_BUFFER_MAX_MS + 1_000);

    // 队列按时间升序，且每个心跳只安排 2~4 个机器人动作
    for (let i = 1; i < schedule.jobs.length; i++) {
      expect(schedule.jobs[i]!.atMs).toBeGreaterThanOrEqual(schedule.jobs[i - 1]!.atMs);
    }
    const firstBeat = beatAt(game, schedule.nextBeatAtMs);
    expect(firstBeat.length).toBeGreaterThanOrEqual(2);
    expect(firstBeat.length).toBeLessThanOrEqual(BOT_ROLLING_BEAT_MAX_BOTS);
  });

  it('心跳到达前不动作；到达后只唤醒一小批机器人，而不是全部 59 个', () => {
    const { game } = startGame();
    const schedule = game.botSchedule!;
    const firstAt = schedule.nextBeatAtMs;

    expect(advanceRollingBots(game, firstAt - 1)).toBe(0);
    expect(game.market.restingOrders()).toHaveLength(0);

    const firstBeat = beatAt(game, firstAt);
    expect(advanceRollingBots(game, firstAt)).toBe(firstBeat.length);

    const firstTeams = new Set(firstBeat.map((j) => j.teamId));
    expect(firstTeams.size).toBeGreaterThanOrEqual(2);
    expect(firstTeams.size).toBeLessThanOrEqual(BOT_ROLLING_BEAT_MAX_BOTS);
    expect(schedule.jobs.length).toBeGreaterThan(300);

    // 第一批只有这几个队的挂单，其他人还没进场
    for (const order of game.market.restingOrders()) {
      expect(firstTeams.has(order.teamId)).toBe(true);
    }
  });

  it('心跳间隔落在 2~5 秒', () => {
    const { game } = startGame();
    const beats = [...new Set((game.botSchedule?.jobs ?? []).map((j) => j.atMs))];
    expect(beats.length).toBeGreaterThan(10);
    for (let i = 1; i < beats.length; i++) {
      const gap = beats[i]! - beats[i - 1]!;
      expect(gap).toBeGreaterThanOrEqual(BOT_ROLLING_BEAT_MIN_MS - 1);
      expect(gap).toBeLessThanOrEqual(BOT_ROLLING_BEAT_MAX_MS + 1);
    }
  });

  it('每次重开都重新洗牌机器人顺序，不固定按编号先手', () => {
    const { game } = startGame();
    const firstA = beatAt(game, game.botSchedule!.nextBeatAtMs).map((j) => j.teamId);

    startRolling(game, 99);
    const firstB = beatAt(game, game.botSchedule!.nextBeatAtMs).map((j) => j.teamId);

    expect(firstA).not.toEqual(firstB);
    // 第一批不应该恰好是编号最小的几个队伍
    expect(firstA).not.toEqual(['GEN1', 'GEN2', 'GEN3', 'GEN4'].slice(0, firstA.length));
  });

  it('分批队列可随场次持久化，重启后继续按剩余动作进场', () => {
    const { game } = startGame();
    const total = game.botSchedule!.jobs.length;

    const saved = JSON.parse(
      JSON.stringify(serializeGame(game), (_k, v) => (typeof v === 'bigint' ? Number(v) : v)),
    ) as SerializedGame;
    const restored = deserializeGame(saved);
    expect(restored.botSchedule?.jobs.length).toBe(total);

    advanceRollingBots(restored, Number.MAX_SAFE_INTEGER);
    expect(restored.market.restingOrders().length + restored.market.trades().length).toBeGreaterThan(0);
    expect(restored.botSchedule?.jobs).toHaveLength(0);
  });
});