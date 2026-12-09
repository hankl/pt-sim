import { describe, expect, it } from 'vitest';
import {
  BOT_ROLLING_PRICE_MAX,
  BOT_ROLLING_PRICE_MIN,
  BOT_ROLLING_STEP_MWH,
  botRollingPriceX10,
  botRollingQty,
} from '../src/botStrategy.js';
import { createAppState } from '../src/app.js';
import { runBase } from '../src/game.js';
import type { GameConfig } from '../src/config.js';

/** 固定序列的伪随机，便于断言 */
function seeded(values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length]!;
}

const makeConfig = (): GameConfig => ({
  totalTeams: 60,
  genTeams: 30,
  retTeams: 30,
  defaultPassword: 'test-pass',
  botAutoReady: true,
  users: [],
});

describe('机器人滚动挂单拆量', () => {
  it('按标的额度上限的一半取整到 100 MWh，且不超过可用额度', () => {
    const mid = seeded([0.5]); // 无抖动

    expect(botRollingQty(960, 2400, mid)).toBe(900); // 煤机：2400/2 = 1200 → 受可用 960 约束
    expect(botRollingQty(1_532, 1_600, mid)).toBe(800); // 燃机：800
    expect(botRollingQty(1_007, 2_880, mid)).toBe(1_000); // 负荷：1440 → 受可用 1007 约束
    expect(botRollingQty(160, 2_400, mid)).toBe(100); // 可用额度不足半额时按可用额度向下取整
  });

  it('剩余额度不足一个整手时全额挂出；无额度不挂单', () => {
    expect(botRollingQty(50, 1_600, seeded([0.5]))).toBe(50);
    expect(botRollingQty(0, 1_600, seeded([0.5]))).toBe(0);
    expect(botRollingQty(1_600, 0, seeded([0.5]))).toBe(0);
  });

  it('抖动后仍是 100 的整数倍，且永远不超过可用额度', () => {
    for (const r of [0, 0.25, 0.5, 0.75, 0.99]) {
      for (const [avail, qcap] of [
        [960, 2_400],
        [1_532, 1_600],
        [1_007, 2_880],
        [50, 1_600],
      ] as const) {
        const qty = botRollingQty(avail, qcap, seeded([r]));
        expect(qty).toBeLessThanOrEqual(avail);
        if (qty > BOT_ROLLING_STEP_MWH) expect(qty % BOT_ROLLING_STEP_MWH).toBe(0);
      }
    }
  });

  it('出清后机器人挂单达到 900~1000 MWh 量级（不再是个位数）', () => {
    const state = createAppState(makeConfig());
    runBase(state.game);
    const market = state.game.market;

    const resting = market.restingOrders();
    expect(resting.length).toBeGreaterThan(0);
    const qtys = resting.map((o) => o.qty).sort((a, b) => a - b);
    expect(qtys[Math.floor(qtys.length / 2)]!).toBeGreaterThanOrEqual(500);

    // 盘口也要有实际深度，而不是空的
    for (const block of [0, 2, 5]) {
      const depth = market.depth(block);
      const levels = [...depth.bids, ...depth.asks];
      expect(levels.length).toBeGreaterThan(0);
      expect(Math.max(...levels.map((l) => l.qty))).toBeGreaterThanOrEqual(500);
    }
  });
});
describe('机器人滚动挂单报价区间', () => {
  it('区间内均匀随机，返回整数 priceX10', () => {
    expect(botRollingPriceX10(BOT_ROLLING_PRICE_MIN, BOT_ROLLING_PRICE_MAX, seeded([0]))).toBe(BOT_ROLLING_PRICE_MIN * 10);
    expect(botRollingPriceX10(BOT_ROLLING_PRICE_MIN, BOT_ROLLING_PRICE_MAX, seeded([1]))).toBe(BOT_ROLLING_PRICE_MAX * 10);
    for (const r of [0.1, 0.33, 0.5, 0.77, 0.99]) {
      const p = botRollingPriceX10(BOT_ROLLING_PRICE_MIN, BOT_ROLLING_PRICE_MAX, seeded([r]));
      expect(p).toBeGreaterThanOrEqual(BOT_ROLLING_PRICE_MIN * 10);
      expect(p).toBeLessThanOrEqual(BOT_ROLLING_PRICE_MAX * 10);
      expect(Number.isInteger(p)).toBe(true);
    }
  });

  it('默认盘口的每一笔挂单都落在 100~900 元/MWh', () => {
    const state = createAppState(makeConfig());
    runBase(state.game);
    const prices = state.game.market.restingOrders().map((o) => o.priceX10);
    expect(prices.length).toBeGreaterThan(0);
    for (const p of prices) {
      expect(p).toBeGreaterThanOrEqual(BOT_ROLLING_PRICE_MIN * 10);
      expect(p).toBeLessThanOrEqual(BOT_ROLLING_PRICE_MAX * 10);
    }
  });

  it('配置的窄区间会生效', () => {
    const state = createAppState({ ...makeConfig(), botRollingPriceMin: 300, botRollingPriceMax: 320 });
    runBase(state.game);
    const prices = state.game.market.restingOrders().map((o) => o.priceX10);
    expect(prices.length).toBeGreaterThan(0);
    for (const p of prices) {
      expect(p).toBeGreaterThanOrEqual(3_000);
      expect(p).toBeLessThanOrEqual(3_200);
    }
  });
});
