import { describe, expect, it } from 'vitest';
import {
  MWH,
  centsToYuanString,
  mwh,
  settleDay,
  type BillCategory,
  type ContractLot,
  type ResourceSettlementInput,
  type ResourceKind,
} from '../src/index.js';

const zeros = () => new Array<number>(96).fill(0);

function res(
  resourceId: string,
  kind: ResourceKind,
  over: Partial<ResourceSettlementInput> = {},
): ResourceSettlementInput {
  return {
    resourceId,
    teamId: `${resourceId}-队`,
    kind,
    node: kind === 'COAL' ? 2 : kind === 'GAS' ? 1 : 3,
    contracts: [],
    daU: zeros(),
    rtU: zeros(),
    daNodePriceC: zeros(),
    daUniformPriceC: zeros(),
    rtNodePriceC: zeros(),
    rtUniformPriceC: zeros(),
    startupCount: 0,
    ...over,
  };
}

const lot = (interval: number, mwhQty: number, priceYuan: number, naturalSign: 1 | -1 = 1): ContractLot => ({
  interval,
  qtyU: mwh(mwhQty),
  priceC: Math.round(priceYuan * 100),
  naturalSign,
});

const item = (r: { items: Array<{ category: BillCategory; amountCents: bigint }> }, c: BillCategory) =>
  r.items.find((i) => i.category === c)?.amountCents ?? 0n;

describe('S1 表10 基础电能量（指南原文例）', () => {
  // 净合同 100 MWh @400；日前 120 @节点 450、统一 430；实时 110 @节点 500
  const gen = res('煤机1', 'GAS', {
    contracts: [lot(0, 100, 400)],
    daU: Object.assign(zeros(), { 0: mwh(120) }),
    rtU: Object.assign(zeros(), { 0: mwh(110) }),
    daNodePriceC: Object.assign(zeros(), { 0: 45_000 }),
    daUniformPriceC: Object.assign(zeros(), { 0: 43_000 }),
    rtNodePriceC: Object.assign(zeros(), { 0: 50_000 }),
    rtUniformPriceC: Object.assign(zeros(), { 0: 50_000 }),
  });
  const load = res('负荷1', 'LOAD');
  const r = settleDay([gen, load]).bills[0]!;

  it('44,000 / 2,000 / 9,000 / −5,000 → 净收入 46,000 元', () => {
    expect(centsToYuanString(item(r, 'CONTRACT_ENERGY'))).toBe('40000.00');
    expect(centsToYuanString(item(r, 'NODE_SPREAD'))).toBe('2000.00');
    expect(centsToYuanString(item(r, 'DA_DEVIATION'))).toBe('9000.00');
    expect(centsToYuanString(item(r, 'RT_DEVIATION'))).toBe('-5000.00');

    const base =
      item(r, 'CONTRACT_ENERGY') + item(r, 'NODE_SPREAD') + item(r, 'DA_DEVIATION') + item(r, 'RT_DEVIATION');
    expect(centsToYuanString(base)).toBe('46000.00');
  });
});

describe('S2 煤机 k 机制（问答 §6 图8 的量级校验）', () => {
  const mkCoal = (id: string, netMwh: number, rtMwh: number, priceYuan = 400) =>
    res(id, 'COAL', {
      contracts: [lot(0, netMwh, priceYuan)],
      rtU: Object.assign(zeros(), { 0: mwh(rtMwh) }),
      daU: Object.assign(zeros(), { 0: mwh(rtMwh) }),
      daNodePriceC: Object.assign(zeros(), { 0: 46_000 }),
      daUniformPriceC: Object.assign(zeros(), { 0: 45_000 }), // 节点价差 10 元/MWh
      rtNodePriceC: Object.assign(zeros(), { 0: 46_000 }),
      rtUniformPriceC: Object.assign(zeros(), { 0: 45_000 }),
    });

  it('净合同 100、实时 60 → k=0.6，先向市场支付 60%（其余 40% 进分摊池）', () => {
    const r = settleDay([mkCoal('煤1', 100, 60), res('负荷1', 'LOAD')]).bills[0]!;
    // 节点价差 100 × 10 = 1,000 元；k=0.6 → 直接回收 600 元
    expect(centsToYuanString(item(r, 'NODE_SPREAD'))).toBe('1000.00');
    expect(centsToYuanString(item(r, 'COAL_K_DIRECT'))).toBe('-600.00');
    // 只剩一台煤机 → 剩余 400 元全额回到自己身上
    expect(centsToYuanString(item(r, 'COAL_K_ALLOC'))).toBe('-400.00');
    // 节点价差对煤机的净贡献被 k 机制完全收回
    const net = item(r, 'NODE_SPREAD') + item(r, 'COAL_K_DIRECT') + item(r, 'COAL_K_ALLOC');
    expect(net).toBe(0n);
  });

  it('两台煤机按净合同电量占比分摊剩余，且总额守恒', () => {
    const r = settleDay([mkCoal('煤1', 100, 60), mkCoal('煤2', 50, 50), res('负荷1', 'LOAD')]);
    const b1 = r.bills[0]!;
    const b2 = r.bills[1]!;
    // 煤1：k=0.6 → 直接回收 600；煤2：k=1 → 直接回收 500，剩余 0
    // S = 400 + 0 = 400 元，按 100:50 分 → 煤1 266.67、煤2 133.33
    expect(centsToYuanString(item(b1, 'COAL_K_DIRECT'))).toBe('-600.00');
    expect(centsToYuanString(item(b2, 'COAL_K_DIRECT'))).toBe('-500.00');
    expect(item(b1, 'COAL_K_ALLOC') + item(b2, 'COAL_K_ALLOC')).toBe(-40_000n);
    expect(centsToYuanString(item(b1, 'COAL_K_ALLOC'))).toBe('-266.67');
  });

  it('净合同为 0 时 k 取 1（无价差金额，不产生回收）', () => {
    const r = settleDay([mkCoal('煤1', 0, 60), res('负荷1', 'LOAD')]).bills[0]!;
    expect(item(r, 'COAL_K_DIRECT')).toBe(0n);
    expect(item(r, 'NODE_SPREAD')).toBe(0n);
  });

  it('k 机制的净收付进入结构性偏差池，由两侧各承担/取得 50%', () => {
    const out = settleDay([mkCoal('煤1', 100, 60), res('负荷1', 'LOAD', { rtU: Object.assign(zeros(), { 0: mwh(100) }) })]);
    // 直接回收 600 + 分摊 400 = 1,000 元被市场收走
    expect(centsToYuanString(out.pools.structuralDeviationCents)).toBe('-1000.00');
    const genRet = item(out.bills[0]!, 'STRUCTURAL_DEVIATION');
    const loadRet = item(out.bills[1]!, 'STRUCTURAL_DEVIATION');
    expect(genRet + loadRet).toBe(100_000n);
    expect(centsToYuanString(genRet)).toBe('500.00');
  });
});

describe('S3 售电商中长期收益回收（问答 §6（二）原例）', () => {
  const load = res('负荷1', 'LOAD', {
    contracts: [lot(0, 1_300, 400)],
    daU: Object.assign(zeros(), { 0: mwh(1_000) }),
    rtU: Object.assign(zeros(), { 0: mwh(1_000) }),
    daUniformPriceC: Object.assign(zeros(), { 0: 50_000 }),
    rtUniformPriceC: Object.assign(zeros(), { 0: 50_000 }),
  });
  const gen = res('煤机1', 'COAL', { rtU: Object.assign(zeros(), { 0: mwh(1_000) }) });

  it('净合同 1,300 / 实时 1,000 / 现货 500 / 基准 400 → 100 × 100 × 1.2 = 12,000 元', () => {
    const out = settleDay([gen, load]);
    expect(out.benchmarks.loadYuanPerMwh).toBeCloseTo(400, 6);
    expect(centsToYuanString(item(out.bills[1]!, 'LOAD_MIDTERM_RECYCLE'))).toBe('-12000.00');
  });
});

describe('S4 G10 日前申报偏差回收 第 66 点（操作指南 §5.4）', () => {
  const load = res('负荷1', 'LOAD', {
    // 第 66 点 = 16:15—16:30 → index 65
    daU: Object.assign(zeros(), { 65: mwh(102.8) }),
    rtU: Object.assign(zeros(), { 65: mwh(109.4) }),
    daUniformPriceC: Object.assign(zeros(), { 65: 55_000 }),
    rtUniformPriceC: Object.assign(zeros(), { 65: 51_500 }),
  });
  const gen = res('煤机1', 'COAL', { rtU: Object.assign(zeros(), { 65: mwh(109.4) }) });

  it('RT 109.4 × 95% = 103.93，DA 102.8 → 1.13 MWh × 35 元 = 39.55 元', () => {
    const out = settleDay([gen, load]);
    const r = out.bills[1]!;
    expect(centsToYuanString(item(r, 'LOAD_DA_DEVIATION_RECYCLE'))).toBe('-39.55');
    const pt = r.intervalItems[65]!.items.find((i) => i.category === 'CONTRACT_ENERGY');
    expect(pt!.amountCents).toBe(0n);
  });

  it('落在 95%~105% 免回收区间内不回收', () => {
    const safe = { ...load, daU: Object.assign(zeros(), { 65: mwh(104) }) };
    const out = settleDay([gen, safe]);
    expect(item(out.bills[1]!, 'LOAD_DA_DEVIATION_RECYCLE')).toBe(0n);
  });

  it('价差方向与偏差方向相反时不回收', () => {
    // 少报但日前价更低 → 无正价差，不回收
    const flipped = {
      ...load,
      daUniformPriceC: Object.assign(zeros(), { 65: 51_500 }),
      rtUniformPriceC: Object.assign(zeros(), { 65: 55_000 }),
    };
    const out = settleDay([gen, flipped]);
    expect(item(out.bills[1]!, 'LOAD_DA_DEVIATION_RECYCLE')).toBe(0n);
  });
});

describe('S5 启动补偿与分摊', () => {
  it('燃机启动一次 12 万元：机组应收、售电商按实时电量分摊', () => {
    const gas = res('燃机1', 'GAS', { startupCount: 1, rtU: Object.assign(zeros(), { 0: mwh(400) }) });
    const load = res('负荷1', 'LOAD', { rtU: Object.assign(zeros(), { 0: mwh(400) }) });
    const out = settleDay([gas, load]);
    expect(centsToYuanString(item(out.bills[0]!, 'STARTUP_COMPENSATION'))).toBe('120000.00');
    expect(centsToYuanString(item(out.bills[1]!, 'STARTUP_COMPENSATION_ALLOC'))).toBe('-120000.00');
    // 自身经营成本同步记启动成本
    expect(centsToYuanString(out.bills[0]!.totals.startupCostCents)).toBe('120000.00');
  });
});

describe('S6 账本闭环与口径', () => {
  it('任意场景下全部资源市场净收支之和为 0', () => {
    const gen1 = res('煤机1', 'COAL', {
      contracts: [lot(0, 5_000, 380), lot(0, 1, 400, -1)],
      daU: Object.assign(zeros(), { 0: mwh(5_200), 1: mwh(4_800) }),
      rtU: Object.assign(zeros(), { 0: mwh(5_100), 1: mwh(5_000) }),
      daNodePriceC: Object.assign(zeros(), { 0: 42_000, 1: 41_000 }),
      daUniformPriceC: Object.assign(zeros(), { 0: 41_500, 1: 40_500 }),
      rtNodePriceC: Object.assign(zeros(), { 0: 43_000, 1: 40_000 }),
      rtUniformPriceC: Object.assign(zeros(), { 0: 42_000, 1: 39_500 }),
      startupCount: 1,
    });
    const gen2 = res('燃机1', 'GAS', {
      rtU: Object.assign(zeros(), { 0: mwh(900) }),
      daU: Object.assign(zeros(), { 0: mwh(800) }),
      daNodePriceC: Object.assign(zeros(), { 0: 42_000 }),
      daUniformPriceC: Object.assign(zeros(), { 0: 41_500 }),
      rtNodePriceC: Object.assign(zeros(), { 0: 45_000 }),
      rtUniformPriceC: Object.assign(zeros(), { 0: 42_000 }),
    });
    const load1 = res('负荷1', 'LOAD', {
      contracts: [lot(0, 6_000, 390)],
      daU: Object.assign(zeros(), { 0: mwh(6_000) }),
      rtU: Object.assign(zeros(), { 0: mwh(6_100) }),
      daUniformPriceC: Object.assign(zeros(), { 0: 41_500 }),
      rtUniformPriceC: Object.assign(zeros(), { 0: 42_000 }),
    });
    const out = settleDay([gen1, gen2, load1]);
    expect(out.checks.marketBalanceCents).toBe(0n);
    expect(out.checks.balanced).toBe(true);
  });

  it('逐点明细之和等于日科目金额', () => {
    const gen1 = res('煤机1', 'COAL', {
      contracts: [lot(0, 3_000, 380), lot(1, 2_000, 390)],
      rtU: Object.assign(zeros(), { 0: mwh(3_100), 1: mwh(1_900) }),
      daU: Object.assign(zeros(), { 0: mwh(3_050), 1: mwh(1_950) }),
      daNodePriceC: Object.assign(zeros(), { 0: 42_000, 1: 41_000 }),
      daUniformPriceC: Object.assign(zeros(), { 0: 41_500, 1: 40_500 }),
      rtNodePriceC: Object.assign(zeros(), { 0: 43_000, 1: 40_000 }),
      rtUniformPriceC: Object.assign(zeros(), { 0: 42_000, 1: 39_500 }),
    });
    const out = settleDay([gen1, res('负荷1', 'LOAD')]);
    const bill = out.bills[0]!;
    for (const c of ['CONTRACT_ENERGY', 'NODE_SPREAD', 'DA_DEVIATION', 'RT_DEVIATION'] as BillCategory[]) {
      const perInterval = bill.intervalItems.reduce(
        (s, iv) => s + (iv.items.find((i) => i.category === c)?.amountCents ?? 0n),
        0n,
      );
      expect(perInterval).toBe(item(bill, c));
    }
  });

  it('售电商综合平均购电成本 = 净购电费用 ÷ 实时日电量', () => {
    const gen = res('煤机1', 'COAL', { rtU: Object.assign(zeros(), { 0: mwh(500) }) });
    const load = res('负荷1', 'LOAD', {
      rtU: Object.assign(zeros(), { 0: mwh(500) }),
      daU: Object.assign(zeros(), { 0: mwh(500) }),
      daUniformPriceC: Object.assign(zeros(), { 0: 40_000 }),
      rtUniformPriceC: Object.assign(zeros(), { 0: 40_000 }),
    });
    const out = settleDay([gen, load]);
    const b = out.bills[1]!;
    expect(b.totals.rtDayMwh).toBeCloseTo(500, 6);
    const expectAvg = Number(-b.totals.marketNetCents) / 100 / 500;
    expect(b.totals.avgPurchasePriceYuan!).toBeCloseTo(expectAvg, 9);
  });

  it('发电商经营收益 = 市场净收入 − 燃料成本 − 启停成本', () => {
    const gen = res('煤机1', 'COAL', {
      rtU: Object.assign(zeros(), { 0: mwh(150) }), // 600 MW 满发一个时段
    });
    const out = settleDay([gen, res('负荷1', 'LOAD', { rtU: Object.assign(zeros(), { 0: mwh(150) }) })]);
    const b = out.bills[0]!;
    // 600 MW × 0.25h = 150 MWh；Fc(600)=214 tce/h → 214,000 元/h × 0.25 = 53,500 元
    expect(centsToYuanString(b.totals.fuelCostCents)).toBe('53500.00');
    expect(b.totals.operatingProfitCents).toBe(b.totals.marketNetCents - b.totals.ownCostCents);
  });
});

describe('S7 全额电量与偏差的符号', () => {
  it('实时电量高于日前 → 实时偏差为正收入（发电商多卖）', () => {
    const gen = res('煤机1', 'COAL', {
      daU: Object.assign(zeros(), { 0: mwh(100) }),
      rtU: Object.assign(zeros(), { 0: mwh(120) }),
      rtNodePriceC: Object.assign(zeros(), { 0: 40_000 }),
      daNodePriceC: Object.assign(zeros(), { 0: 40_000 }),
    });
    const out = settleDay([gen, res('负荷1', 'LOAD')]);
    expect(centsToYuanString(item(out.bills[0]!, 'RT_DEVIATION'))).toBe('8000.00');
  });

  it('发电商买回合约 → 原价合同电费为应付', () => {
    const gen = res('煤机1', 'COAL', { contracts: [lot(0, 100, 400, -1)] });
    const out = settleDay([gen, res('负荷1', 'LOAD')]);
    expect(centsToYuanString(item(out.bills[0]!, 'CONTRACT_ENERGY'))).toBe('-40000.00');
  });

  it('售电商转卖合约 → 原价合同电费为应收', () => {
    const load = res('负荷1', 'LOAD', { contracts: [lot(0, 20, 460, -1)] });
    const out = settleDay([load, res('煤机1', 'COAL')]);
    expect(centsToYuanString(item(out.bills[0]!, 'CONTRACT_ENERGY'))).toBe('9200.00');
  });
});

describe('S1b 问答 §2/§5 售电商三段式结算（45/85/88 原例）', () => {
  // 合同：基荷 25 MWh@400 + 峰段 12.5@450 + 能量块 7.5@480 = 45 MWh，合同款 19,225 元
  // 日前出清 85，实时 88；日前统一价 500，实时统一价 600
  const load = res('负荷1', 'LOAD', {
    contracts: [lot(0, 25, 400), lot(0, 12.5, 450), lot(0, 7.5, 480)],
    daU: Object.assign(zeros(), { 0: mwh(85) }),
    rtU: Object.assign(zeros(), { 0: mwh(88) }),
    daUniformPriceC: Object.assign(zeros(), { 0: 50_000 }),
    rtUniformPriceC: Object.assign(zeros(), { 0: 60_000 }),
  });
  const gen = res('煤机1', 'COAL', {
    rtU: Object.assign(zeros(), { 0: mwh(88) }),
    daU: Object.assign(zeros(), { 0: mwh(85) }),
    daNodePriceC: Object.assign(zeros(), { 0: 50_000 }),
    daUniformPriceC: Object.assign(zeros(), { 0: 50_000 }),
    rtNodePriceC: Object.assign(zeros(), { 0: 60_000 }),
    rtUniformPriceC: Object.assign(zeros(), { 0: 60_000 }),
  });
  const out = settleDay([gen, load]);
  const r = out.bills[1]!;

  it('合同 19,225 + 日前差额 20,000 + 实时差额 1,800 = 41,025 元（全部为支出）', () => {
    expect(centsToYuanString(item(r, 'CONTRACT_ENERGY'))).toBe('-19225.00');
    expect(centsToYuanString(item(r, 'DA_DEVIATION'))).toBe('-20000.00');
    expect(centsToYuanString(item(r, 'RT_DEVIATION'))).toBe('-1800.00');

    const energyCost = -(
      item(r, 'CONTRACT_ENERGY') + item(r, 'DA_DEVIATION') + item(r, 'RT_DEVIATION')
    );
    expect(centsToYuanString(energyCost)).toBe('41025.00');
  });

  it('对照：不签合同则费用 85×500 + 3×600 = 44,300 元', () => {
    const noContract = res('负荷1', 'LOAD', {
      daU: Object.assign(zeros(), { 0: mwh(85) }),
      rtU: Object.assign(zeros(), { 0: mwh(88) }),
      daUniformPriceC: Object.assign(zeros(), { 0: 50_000 }),
      rtUniformPriceC: Object.assign(zeros(), { 0: 60_000 }),
    });
    const b = settleDay([gen, noContract]).bills[1]!;
    const cost = -(item(b, 'CONTRACT_ENERGY') + item(b, 'DA_DEVIATION') + item(b, 'RT_DEVIATION'));
    expect(centsToYuanString(cost)).toBe('44300.00');
  });
});
