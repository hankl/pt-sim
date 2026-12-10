import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PTDF,
  LOAD_PROFILE_MWH,
  NETWORK,
  SYSTEM,
  UNIT_TECH,
  averageCostYuanPerMwh,
  checkQuota,
  dcFlows,
  fuelCostYuanPerHour,
  fuelPerHour,
  marginalCostYuanPerMwh,
  maxWholeMwh,
  mwh,
  quotaView,
  rollingContractCurve,
  systemLoadMwh,
  toMwh,
  type QuotaState,
} from '../src/index.js';

describe('参数表自检（防止抄错数）', () => {
  it('单负荷日电量 11,387.3 MWh，系统 307,457.1 MWh', () => {
    const sum = LOAD_PROFILE_MWH.reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(SYSTEM.singleLoadDayMwh, 6);
    expect(sum * SYSTEM.teamsPerSide).toBeCloseTo(SYSTEM.dayEnergyMwh, 6);
  });

  it('系统峰值 16,200 MW、谷值 9,007.2 MW 与公告一致', () => {
    const sys = systemLoadMwh();
    // MWh/15min → MW = ×4
    expect(Math.max(...sys) * 4).toBe(SYSTEM.peakLoadMw);
    expect(Math.min(...sys) * 4).toBe(SYSTEM.valleyLoadMw);
  });

  it('煤机有效容量 27 台恰好等于高峰负荷 → 高峰必然紧张', () => {
    expect(SYSTEM.teamsPerSide * UNIT_TECH.COAL.maxMw).toBe(SYSTEM.peakLoadMw);
    expect(SYSTEM.teamsPerSide * UNIT_TECH.COAL.maxMw + SYSTEM.teamsPerSide * UNIT_TECH.GAS.maxMw).toBe(
      SYSTEM.totalCapacityMw,
    );
  });
});

describe('燃料成本与边际成本锚点', () => {
  it('煤机 600 MW：214 tce/h、21.4 万元/h、边际 460 元/MWh', () => {
    expect(fuelPerHour('COAL', 600)).toBeCloseTo(214, 9);
    expect(fuelCostYuanPerHour('COAL', 600)).toBeCloseTo(214_000, 6);
    expect(marginalCostYuanPerMwh('COAL', 600)).toBeCloseTo(460, 9);
    expect(averageCostYuanPerMwh('COAL', 600)).toBeCloseTo(356.6667, 3);
  });

  it('煤机 240 MW：边际 316 元/MWh，平均 309.67 元/MWh', () => {
    expect(marginalCostYuanPerMwh('COAL', 240)).toBeCloseTo(316, 9);
    expect(averageCostYuanPerMwh('COAL', 240)).toBeCloseTo(309.6667, 3);
  });

  it('燃机 400 MW：74,900 Nm3/h、17.227 万元/h、边际 483 元/MWh', () => {
    expect(fuelPerHour('GAS', 400)).toBeCloseTo(74_900, 9);
    expect(fuelCostYuanPerHour('GAS', 400)).toBeCloseTo(172_270, 6);
    expect(marginalCostYuanPerMwh('GAS', 400)).toBeCloseTo(483, 9);
  });

  it('燃机 80 MW：边际 394.68 元/MWh', () => {
    expect(marginalCostYuanPerMwh('GAS', 80)).toBeCloseTo(394.68, 9);
  });

  it('停机（出力 0）不计燃料成本', () => {
    expect(fuelCostYuanPerHour('COAL', 0)).toBe(0);
  });
});

describe('G4 额度引擎（指南原文例）', () => {
  const base: QuotaState = {
    qcapU: mwh(100),
    q0U: mwh(60),
    filledForwardU: 0,
    filledReverseU: 0,
    restingForwardU: 0,
    restingReverseU: 0,
  };

  it('Q0=60 时剩余可售 40', () => {
    expect(quotaView(base).maxForwardOrderMwh).toBe(40);
  });

  it('挂卖 15 成交 10 余 5 → 剩余可售 25', () => {
    const v = quotaView({ ...base, filledForwardU: mwh(10), restingForwardU: mwh(5) });
    expect(v.netU).toBe(mwh(70));
    expect(toMwh(v.forwardAvailU)).toBe(25);
  });

  it('换向后可买回 60；买回 20 后剩 40；发布后净仓位 50', () => {
    const afterFlip = quotaView({ ...base, filledForwardU: mwh(10), restingForwardU: mwh(0) });
    expect(toMwh(afterFlip.reverseAvailU)).toBe(60);

    const afterBuyBack = quotaView({ ...base, filledForwardU: mwh(10), filledReverseU: mwh(20) });
    expect(toMwh(afterBuyBack.reverseAvailU)).toBe(40);
    expect(toMwh(afterBuyBack.netU)).toBe(50);
  });

  it('Q0=0 的资源本场没有可买回额度', () => {
    const v = quotaView({ ...base, q0U: 0 });
    expect(v.reverseAvailU).toBe(0);
    expect(checkQuota(v, 'REVERSE', 1)).toEqual({ maxAllowed: 0 });
  });

  it('下单取整：可用 533.333 MWh → 最多报 533', () => {
    const v = quotaView({ ...base, qcapU: mwh(2400), q0U: 533_333_333 });
    expect(maxWholeMwh(v.forwardAvailU)).toBe(1_866);
    const v2 = quotaView({ ...base, qcapU: mwh(2400), q0U: mwh(2400) - 533_333_333 });
    expect(v2.maxForwardOrderMwh).toBe(533);
  });
});

describe('PTDF 与直流潮流', () => {
  it('3 节点 PTDF 与手算一致', () => {
    const expectPtdf: Record<string, Record<number, number>> = {
      L12: { 1: 0, 2: -0.625, 3: -0.375 },
      L23: { 1: 0, 2: 0.375, 3: -0.375 },
      L13: { 1: 0, 2: -0.375, 3: -0.625 },
    };
    for (const [lineId, cols] of Object.entries(expectPtdf)) {
      const col = DEFAULT_PTDF.byLine.get(lineId)!;
      for (const [node, v] of Object.entries(cols)) {
        expect(col.get(Number(node))!).toBeCloseTo(v, 9);
      }
    }
  });

  it('高峰全额煤机出力 16,200 MW 时 L23 越限（=12,150 > 11,900）', () => {
    const d = SYSTEM.peakLoadMw;
    const flows = dcFlows(DEFAULT_PTDF, new Map([[2, d], [3, -d]]));
    expect(flows.get('L23')!).toBeCloseTo(12_150, 6);
    expect(flows.get('L23')!).toBeGreaterThan(NETWORK.lines[1]!.limitMw);
  });

  it('煤机顶到 15,533.33 MW + 燃机 666.67 MW 时 L23 正好压线', () => {
    const coal = 15_533.3333;
    const gas = SYSTEM.peakLoadMw - coal;
    const flows = dcFlows(DEFAULT_PTDF, new Map([[1, gas], [2, coal], [3, -SYSTEM.peakLoadMw]]));
    expect(flows.get('L23')!).toBeCloseTo(NETWORK.lines[1]!.limitMw, 3);
    expect(flows.get('L13')!).toBeCloseTo(4_300, 3);
  });

  it('低谷 9,007.2 MW 全由煤机承担 → 无阻塞', () => {
    const d = SYSTEM.valleyLoadMw;
    const flows = dcFlows(DEFAULT_PTDF, new Map([[2, d], [3, -d]]));
    for (const line of NETWORK.lines) expect(Math.abs(flows.get(line.id)!)).toBeLessThan(line.limitMw);
    expect(Math.abs(flows.get('L23')!)).toBeCloseTo(6_755.4, 6);
  });
});

describe('滚动撮合合约曲线', () => {
  it('08:00—12:00（范围3）成交 40 MWh → 每 15min +2.5 MWh', () => {
    const c = rollingContractCurve(mwh(40), 2);
    expect(c.slice(32, 48).map(toMwh)).toEqual(new Array(16).fill(2.5));
    expect(c.slice(0, 32).every((x) => x === 0)).toBe(true);
    expect(c.slice(48).every((x) => x === 0)).toBe(true);
  });

  it('12:00—16:00（范围4）同样 +2.5，且曲线守恒', () => {
    const c = rollingContractCurve(mwh(40), 3);
    expect(c.slice(48, 64).map(toMwh)).toEqual(new Array(16).fill(2.5));
    expect(toMwh(c.reduce((a, b) => a + b, 0))).toBe(40);
  });

  it('不整除时残差由该范围末段吸收', () => {
    const c = rollingContractCurve(mwh(7), 0);
    expect(toMwh(c.reduce((a, b) => a + b, 0))).toBe(7);
  });
});
