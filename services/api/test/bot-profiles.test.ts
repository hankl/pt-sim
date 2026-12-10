import { describe, expect, it } from 'vitest';
import { marginalCostYuanPerMwh } from '@pt/engine';
import { createAppState } from '../src/app.js';
import { botRollingAnchorYuan, genBotProfile, retBotProfile } from '../src/botStrategy.js';
import {
  advanceRollingBots,
  perLoadDayMwh,
  perLoadRtMwh,
  resourceNetMwh,
  runBase,
  runDay,
  runRolling,
} from '../src/game.js';
import type { GameConfig } from '../src/config.js';

const makeConfig = (): GameConfig => ({
  totalTeams: 54,
  genTeams: 27,
  retTeams: 27,
  defaultPassword: 'test-pass',
  botAutoReady: true,
  users: [],
});

const SIDE = makeConfig().genTeams;
const totalQty = (segments: Array<{ qty: number }>) => segments.reduce((s, x) => s + x.qty, 0);

describe('机器人画像与基荷申报差异化', () => {
  it('发电/售电画像按队伍编号确定，重启后仍可复现', () => {
    expect(genBotProfile('GEN1').style).toBe('BALANCED');
    expect(genBotProfile('GEN2').style).toBe('TAKER');
    expect(genBotProfile('GEN3').style).toBe('HOLDBACK');
    expect(genBotProfile('GEN4').style).toBe('PEAKER');
    expect(genBotProfile('GEN5').style).toBe('CONSERVATIVE');
    expect(genBotProfile('GEN7')).toEqual(genBotProfile('GEN1'));

    expect(retBotProfile('RET1').style).toBe('BALANCED');
    expect(retBotProfile('RET2').style).toBe('ARBITRAGE');
    expect(retBotProfile('RET3').style).toBe('CONSERVATIVE');
    expect(retBotProfile('RET4').style).toBe('AGGRESSIVE');
    expect(retBotProfile('RET7')).toEqual(retBotProfile('RET1'));
  });

  it('惜售型煤机基荷申报更少、报价更高；保守型保留大部分额度', () => {
    const state = createAppState(makeConfig());
    const balanced = state.game.declarations.get('煤机1')!;
    const holdback = state.game.declarations.get('煤机3')!;
    const conservative = state.game.declarations.get('煤机5')!;

    expect(totalQty(holdback.segments)).toBeLessThan(totalQty(balanced.segments));
    expect(totalQty(conservative.segments)).toBeLessThan(totalQty(balanced.segments));
    expect(holdback.segments[0]!.priceX10).toBeGreaterThan(balanced.segments[0]!.priceX10);
  });

  it('燃机基荷不再是象征性 1,500 MWh', () => {
    const state = createAppState(makeConfig());
    for (let i = 1; i <= SIDE; i++) {
      const gas = state.game.declarations.get(`燃机${i}`)!;
      expect(totalQty(gas.segments)).toBeGreaterThan(1_500);
    }
    const holdback = totalQty(state.game.declarations.get('燃机3')!.segments);
    const taker = totalQty(state.game.declarations.get('燃机2')!.segments);
    expect(taker).toBeGreaterThan(holdback);
  });

  it('基荷出清后售电机器人至少锁足 80% 底仓', () => {
    const state = createAppState(makeConfig());
    const result = runBase(state.game);
    for (let i = 1; i <= SIDE; i++) {
      const qty = result.fills.find((f) => f.resourceId === `负荷${i}`)?.qty ?? 0;
      expect(qty / perLoadDayMwh).toBeGreaterThanOrEqual(0.8);
    }
  });
});

describe('日前报价与售电 95%~105% 微调', () => {
  it('保出清画像会压价，燃机高峰画像首末段价差更大', () => {
    const state = createAppState(makeConfig());
    const coal1 = state.game.genBids.get('煤机1')!; // BALANCED
    const coal2 = state.game.genBids.get('煤机2')!; // TAKER / COMPETITIVE
    const gas1 = state.game.genBids.get('燃机1')!; // BALANCED
    const gas4 = state.game.genBids.get('燃机4')!; // PEAKER

    const firstCoalCostX10 = Math.round(marginalCostYuanPerMwh('COAL', 120) * 10);
    expect(coal2.segments[0]!.priceX10).toBeLessThan(firstCoalCostX10);
    expect(coal1.segments[0]!.priceX10).toBeGreaterThan(coal2.segments[0]!.priceX10);

    const spread = (segments: Array<{ priceX10: number }>) =>
      segments.at(-1)!.priceX10 / segments[0]!.priceX10;
    expect(spread(gas4.segments)).toBeGreaterThan(spread(gas1.segments));
  });

  it('少数激进售电在 95%~105% 内微调，其余照实时曲线申报', () => {
    const state = createAppState(makeConfig());
    const flat = state.game.loadPoints.get('负荷1')!; // BALANCED / FLAT
    const tweak = state.game.loadPoints.get('负荷2')!; // ARBITRAGE / TWEAK

    for (let i = 0; i < 96; i++) {
      expect(flat[i]).toBeCloseTo(perLoadRtMwh[i]!, 1);
      const ratio = tweak[i]! / perLoadRtMwh[i]!;
      expect(ratio).toBeGreaterThanOrEqual(0.95);
      expect(ratio).toBeLessThanOrEqual(1.05);
    }
    expect(tweak).not.toEqual(flat);
  });
});

describe('滚动阶段：主动吃单、换向与净仓红线', () => {
  it('煤机净仓不超过 120%/2,880 免考线，售电净仓守在 80%~120%', () => {
    const state = createAppState(makeConfig());
    runBase(state.game);
    const schedule = state.game.botSchedule!;
    advanceRollingBots(state.game, Number.MAX_SAFE_INTEGER);

    for (let i = 1; i <= SIDE; i++) {
      const coal = `煤机${i}`;
      const expected = schedule.expectedRtMwh[coal] ?? 0;
      const net = resourceNetMwh(state.game, coal);
      const exempt = 2_880;
      const upper = Math.max(exempt, expected * 1.2);
      const lower = expected * 0.6 > exempt ? expected * 0.6 : 0;
      expect(net).toBeLessThanOrEqual(upper + 2);
      if (net > exempt + 2) expect(net).toBeGreaterThanOrEqual(lower - 2);

      const load = `负荷${i}`;
      const loadNet = resourceNetMwh(state.game, load);
      expect(loadNet).toBeGreaterThanOrEqual(perLoadDayMwh * 0.8 - 2);
      expect(loadNet).toBeLessThanOrEqual(perLoadDayMwh * 1.2 + 2);
    }
  });

  it('人类挂出的高溢价买单会被发电机器人吃掉', () => {
    const state = createAppState({ ...makeConfig(), users: [{ name: 'pc1', role: 'RET' }] });
    runBase(state.game);
    const blockNo = 2;
    const anchor = botRollingAnchorYuan(blockNo);
    const bidX10 = Math.round((anchor + 50) * 10);
    state.game.market.submit({
      resourceId: '负荷1',
      blockNo,
      priceX10: bidX10,
      qty: 100,
      nowMs: Date.now(),
    });

    advanceRollingBots(state.game, Number.MAX_SAFE_INTEGER);
    const fills = state.game.market
      .trades()
      .filter((t) => t.blockNo === blockNo && t.buyResourceId === '负荷1');
    expect(fills.length).toBeGreaterThan(0);
    expect(fills.some((t) => t.takerSide === 'SELL')).toBe(true);
    // 人类是挂单方，成交价应为其高买价（在簿价）
    for (const t of fills) expect(t.priceC).toBe(bidX10 * 10);
  });

  it('燃机滚动卖出量明显高于基荷，且售电出现换向卖出成交', () => {
    const state = createAppState(makeConfig());
    const base = runBase(state.game);
    const schedule = state.game.botSchedule!;
    advanceRollingBots(state.game, Number.MAX_SAFE_INTEGER);

    let gasBase = 0;
    let gasNet = 0;
    let gasHigh = 0;
    for (let i = 1; i <= SIDE; i++) {
      const id = `燃机${i}`;
      gasBase += base.fills.find((f) => f.resourceId === id)?.qty ?? 0;
      const net = resourceNetMwh(state.game, id);
      gasNet += net;
      if (net > 2_000) gasHigh += 1;
    }
    expect(gasNet).toBeGreaterThan(gasBase);
    expect(gasHigh).toBeGreaterThan(0);

    const trades = state.game.market.trades();
    expect(trades.some((t) => t.sellResourceId.startsWith('负荷'))).toBe(true);
    expect(trades.some((t) => t.takerSide === 'SELL' && t.sellResourceId.startsWith('煤机'))).toBe(true);
    expect(schedule.expectedRtMwh['煤机1']).toBeGreaterThan(0);
  });

  it('结算后煤机/售电中长期回收为 0，账本仍闭环', () => {
    const state = createAppState(makeConfig());
    runBase(state.game);
    advanceRollingBots(state.game, Number.MAX_SAFE_INTEGER);
    runRolling(state.game);
    const day = runDay(state.game);

    expect(day.settlement.pools.genMidtermRecycleCents).toBe(0n);
    expect(day.settlement.pools.loadMidtermRecycleCents).toBe(0n);
    expect(day.settlement.pools.loadDaDeviationRecycleCents).toBe(0n);
    expect(day.settlement.checks.balanced).toBe(true);
  });
});

