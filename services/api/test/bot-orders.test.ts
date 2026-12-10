import { describe, expect, it } from 'vitest';
import {
  BOT_ROLLING_BLOCK_ANCHOR_YUAN,
  BOT_ROLLING_PRICE_MAX,
  BOT_ROLLING_PRICE_MIN,
  BOT_ROLLING_PRICE_TIERS,
  BOT_ROLLING_STEP_MWH,
  botRollingAnchorYuan,
  botRollingPriceX10,
  botRollingQty,
} from '../src/botStrategy.js';
import { createAppState } from '../src/app.js';
import { advanceRollingBots, runBase } from '../src/game.js';
import type { GameConfig } from '../src/config.js';

/** 固定序列的伪随机，便于断言 */
function seeded(values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length]!;
}

/** 与场次生成同款的确定性伪随机 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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
    advanceRollingBots(state.game, Number.MAX_SAFE_INTEGER); // 测试中直接排空分批进场队列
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
describe('机器人滚动挂单报价区间（锚定分块公允价）', () => {
  it('6 个四小时块锚点呈谷段低、峰段高', () => {
    expect(BOT_ROLLING_BLOCK_ANCHOR_YUAN).toHaveLength(6);
    expect(botRollingAnchorYuan(0)).toBe(320);
    expect(botRollingAnchorYuan(0)).toBeLessThan(botRollingAnchorYuan(2));
    expect(botRollingAnchorYuan(2)).toBeLessThan(botRollingAnchorYuan(3));
    expect(botRollingAnchorYuan(5)).toBeLessThan(botRollingAnchorYuan(3));
  });

  it('按 70/20/10 三档抽偏差，且每档都不超过对应上限', () => {
    const anchor = botRollingAnchorYuan(3); // 350
    const q = (tierRoll: number, magnitudeRoll: number, signRoll: number) =>
      botRollingPriceX10(
        3,
        BOT_ROLLING_PRICE_MIN,
        BOT_ROLLING_PRICE_MAX,
        seeded([tierRoll, magnitudeRoll, signRoll]),
      );

    expect(q(0, 0, 0)).toBe(Math.round(anchor * 10)); // 理性档中心
    expect(q(0, 1, 0)).toBe(Math.round((anchor - 25) * 10)); // 理性档下沿
    expect(q(0, 1, 1)).toBe(Math.round((anchor + 25) * 10)); // 理性档上沿
    expect(q(0.8, 0, 0)).toBe(Math.round((anchor - 25) * 10)); // 博弈档内沿
    expect(q(0.8, 1, 0)).toBe(Math.round((anchor - 50) * 10)); // 博弈档外沿
    expect(q(0.8, 1, 1)).toBe(Math.round((anchor + 50) * 10));
    expect(q(0.95, 0, 0)).toBe(Math.round((anchor - 50) * 10)); // 情绪档内沿
    expect(q(0.95, 1, 0)).toBe(Math.round((anchor - 80) * 10)); // 情绪档外沿
    expect(q(0.95, 1, 1)).toBe(Math.round((anchor + 80) * 10));

    for (const block of [0, 1, 2, 3, 4, 5]) {
      for (let i = 0; i < 2_000; i++) {
        const r = mulberry32(block * 10_000 + i);
        const p = botRollingPriceX10(block, BOT_ROLLING_PRICE_MIN, BOT_ROLLING_PRICE_MAX, r);
        expect(Number.isInteger(p)).toBe(true);
        expect(Math.abs(p / 10 - botRollingAnchorYuan(block))).toBeLessThanOrEqual(80 + 1e-9);
      }
    }
  });

  it('大量报价的偏差分布约为 70% / 20% / 10%', () => {
    const rand = mulberry32(20261206);
    const counts = [0, 0, 0];
    const n = 20_000;
    for (let i = 0; i < n; i++) {
      const block = i % 6;
      const p = botRollingPriceX10(block, BOT_ROLLING_PRICE_MIN, BOT_ROLLING_PRICE_MAX, rand) / 10;
      const dev = Math.abs(p - botRollingAnchorYuan(block));
      if (dev <= BOT_ROLLING_PRICE_TIERS[0].maxDeviationYuan) counts[0]! += 1;
      else if (dev <= BOT_ROLLING_PRICE_TIERS[1].maxDeviationYuan) counts[1]! += 1;
      else counts[2]! += 1;
    }

    expect(counts[0]! / n).toBeGreaterThan(0.66);
    expect(counts[0]! / n).toBeLessThan(0.74);
    expect(counts[1]! / n).toBeGreaterThan(0.16);
    expect(counts[1]! / n).toBeLessThan(0.24);
    expect(counts[2]! / n).toBeGreaterThan(0.06);
    expect(counts[2]! / n).toBeLessThan(0.14);
  });

  it('默认盘口不再出现偏离公允价 150~300 元的极端废单', () => {
    const state = createAppState(makeConfig());
    runBase(state.game);
    advanceRollingBots(state.game, Number.MAX_SAFE_INTEGER);
    const orders = state.game.market.restingOrders();
    expect(orders.length).toBeGreaterThan(0);

    for (const o of orders) {
      const anchor = botRollingAnchorYuan(o.blockNo);
      expect(o.priceX10 / 10).toBeGreaterThanOrEqual(anchor - 80);
      expect(o.priceX10 / 10).toBeLessThanOrEqual(anchor + 80);
      // 100~900 的保护区间仍然有效
      expect(o.priceX10).toBeGreaterThanOrEqual(BOT_ROLLING_PRICE_MIN * 10);
      expect(o.priceX10).toBeLessThanOrEqual(BOT_ROLLING_PRICE_MAX * 10);
    }
  });

  it('比赛设置里的保护区间仍能裁剪异常报价', () => {
    const state = createAppState({ ...makeConfig(), botRollingPriceMin: 300, botRollingPriceMax: 320 });
    runBase(state.game);
    advanceRollingBots(state.game, Number.MAX_SAFE_INTEGER);
    const prices = state.game.market.restingOrders().map((o) => o.priceX10);
    expect(prices.length).toBeGreaterThan(0);
    for (const p of prices) {
      expect(p).toBeGreaterThanOrEqual(3_000);
      expect(p).toBeLessThanOrEqual(3_200);
    }
  });
});
