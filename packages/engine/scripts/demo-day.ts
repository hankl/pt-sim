/**
 * 全链路演练：基荷集中竞价 → 日前/实时现货 → 日结算 → 排名。
 *
 * 这是「一天完整跑一遍」的入口：所有数字都由引擎算出（无手工输入），
 * 用来检查三条链路衔接处（合约曲线 → 现货电量 → 账单）是否有缝隙。
 *
 * 运行：pnpm --filter @pt/engine demo:day
 */
import {
  DEFAULT_BIDS,
  MWH,
  RESOURCES,
  SYSTEM,
  UNIT_TECH,
  baseContractCurve,
  buildCommitment,
  centsToYuanString,
  clearBaseAuction,
  clearSpot,
  fmtPrice,
  marginalCostYuanPerMwh,
  mwh,
  settleDay,
  systemLoadMwh,
  toMwh,
  type ContractLot,
  type Declaration,
  type GenBid,
  type ResourceSettlementInput,
  type SpotUnit,
} from '../src/index.js';

const INTERVALS = 96;
const TEAMS = SYSTEM.teamsPerSide;

// ── 1. 基荷集中竞价（发电商按边际成本报价，售电商按预期现货价报价） ──
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261206);
const jitter = (base: number, pct: number) => base * (1 + (rand() * 2 - 1) * pct);
const clampPrice = (y: number) => Math.min(800, Math.max(200, Math.round(y * 10) / 10));

const coalIds = Array.from({ length: TEAMS }, (_, i) => `煤机${i + 1}`);
const gasIds = Array.from({ length: TEAMS }, (_, i) => `燃机${i + 1}`);
const loadIds = Array.from({ length: TEAMS }, (_, i) => `负荷${i + 1}`);

const declarations: Declaration[] = [
  ...coalIds.map((id, i) => {
    const ends = [240, 330, 420, 510, 600];
    const segs = ends.map((e, k) => {
      const from = k === 0 ? 240 : ends[k - 1]!;
      const avg = (from + e) / 2;
      const weight = [0.9, 1.1, 1, 1, 1][k]!;
      return { qty: Math.round((RESOURCES.COAL.dayQuotaMwh / 5) * weight), priceX10: clampPrice(marginalCostYuanPerMwh('COAL', avg) * jitter(1.05, 0.05)) * 10 };
    });
    for (let k = 1; k < segs.length; k++) if (segs[k]!.priceX10 <= segs[k - 1]!.priceX10) segs[k]!.priceX10 = segs[k - 1]!.priceX10 + 10;
    void i;
    return { resourceId: id, side: 'SELL' as const, segments: segs };
  }),
  ...gasIds.map((id) => {
    const ends = [80, 160, 240, 320, 400];
    const segs = ends.map((e, k) => {
      const from = k === 0 ? 80 : ends[k - 1]!;
      return { qty: 300, priceX10: clampPrice(marginalCostYuanPerMwh('GAS', (from + e) / 2) * jitter(1.02, 0.04)) * 10 };
    });
    for (let k = 1; k < segs.length; k++) if (segs[k]!.priceX10 <= segs[k - 1]!.priceX10) segs[k]!.priceX10 = segs[k - 1]!.priceX10 + 10;
    return { resourceId: id, side: 'SELL' as const, segments: segs };
  }),
  ...loadIds.map((id) => {
    const expectedSpot = 395 + rand() * 70;
    const ratios = [0.35, 0.25, 0.2, 0.12, 0.08];
    const segs = ratios.map((r, k) => ({
      qty: Math.round(11_387.3 * (0.95 + rand() * 0.15) * r),
      priceX10: clampPrice(expectedSpot * (1.12 - k * 0.06)) * 10,
    }));
    for (let k = 1; k < segs.length; k++) if (segs[k]!.priceX10 >= segs[k - 1]!.priceX10) segs[k]!.priceX10 = segs[k - 1]!.priceX10 - 10;
    return { resourceId: id, side: 'BUY' as const, segments: segs };
  }),
];

const quota: Record<string, number> = {};
for (const id of coalIds) quota[id] = RESOURCES.COAL.dayQuotaMwh;
for (const id of gasIds) quota[id] = RESOURCES.GAS.dayQuotaMwh;
for (const id of loadIds) quota[id] = RESOURCES.LOAD.dayQuotaMwh;

const base = clearBaseAuction({ declarations, quotaRemainingMwh: quota });
const fillOf = new Map(base.fills.map((f) => [f.resourceId, f]));

// ── 2. 合约曲线（基荷均分到 96 点） ──
const contractCurve = new Map<string, number[]>();
for (const f of base.fills) contractCurve.set(f.resourceId, baseContractCurve(mwh(f.qty)));
const curveOf = (id: string) => contractCurve.get(id) ?? new Array<number>(INTERVALS).fill(0);

// ── 3. 现货：日前（售电商申报 98%）与实时（冻结实时负荷） ──
/** 单个负荷的实时电量（MWh/15min） */
const perLoadRtMwh = systemLoadMwh().map((v) => v / TEAMS);
/** 单个负荷的日前申报（MWh/15min），公告默认申报 = 冻结实时电量 */
const DA_RATIO = 1.0;
const perLoadDaMwh = perLoadRtMwh.map((v) => Math.round((v * DA_RATIO) / 0.1) * 0.1);
/** 系统负荷（MW） */
const rtLoadMw = perLoadRtMwh.map((v) => (v * TEAMS) / 0.25);
const daLoadMw = perLoadDaMwh.map((v) => (v * TEAMS) / 0.25);

const mkUnit = (kind: 'COAL' | 'GAS', i: number): { unit: SpotUnit; bid: GenBid } => {
  const t = UNIT_TECH[kind];
  const node = kind === 'COAL' ? 2 : 1;
  return {
    unit: {
      unitId: `${kind}-${i}`,
      node,
      kind,
      minMw: t.minMw,
      maxMw: t.maxMw,
      rampUpMwPerInterval: t.rampUpMwPerMin * 15,
      rampDownMwPerInterval: t.rampDownMwPerMin * 15,
      minUpIntervals: t.minUpMin / 15,
      minDownIntervals: t.minDownMin / 15,
      startupCostYuan: t.startupCostYuan,
      initialOn: kind === 'COAL',
      initialMw: kind === 'COAL' ? 240 : 0,
      initialElapsedIntervals: t.minUpMin / 15,
      compensationYuan: t.startupCostYuan,
    },
    bid: { unitId: `${kind}-${i}`, node, kind, segments: DEFAULT_BIDS[kind].map((s) => ({ endMw: s.endMw, priceX10: s.priceX10 })) },
  };
};

const fleet = [...Array.from({ length: TEAMS }, (_, i) => mkUnit('COAL', i)), ...Array.from({ length: TEAMS }, (_, i) => mkUnit('GAS', i))];
const units = fleet.map((x) => x.unit);
const bids = fleet.map((x) => x.bid);

const daCommit = buildCommitment(units, bids, daLoadMw, {});
const da = clearSpot(units, bids, daLoadMw, { commitment: daCommit });
const rt = clearSpot(units, bids, rtLoadMw, { commitment: daCommit });

// ── 4. 结算输入 ──
const coalUnits = units.filter((u) => u.kind === 'COAL');
const gasUnits = units.filter((u) => u.kind === 'GAS');

function contractsOf(resourceId: string): ContractLot[] {
  const curve = curveOf(resourceId);
  return curve
    .map((q, i) => ({ interval: i, qtyU: q, priceC: base.priceC ?? 0, naturalSign: 1 as const }))
    .filter((l) => l.qtyU > 0);
}

const U = (mwhValue: number) => mwh(mwhValue);

const genInputs = (unit: SpotUnit): ResourceSettlementInput => ({
  resourceId: unit.unitId.replace('COAL', '煤机').replace('GAS', '燃机'),
  teamId: unit.unitId,
  kind: unit.kind,
  node: unit.node,
  contracts: contractsOf(unit.unitId.replace('COAL', '煤机').replace('GAS', '燃机')),
  daU: da.intervals.map((iv) => U((iv.outputMw[unit.unitId] ?? 0) * 0.25)),
  rtU: rt.intervals.map((iv) => U((iv.outputMw[unit.unitId] ?? 0) * 0.25)),
  daNodePriceC: da.intervals.map((iv) => iv.nodePriceC[unit.node] ?? 0),
  daUniformPriceC: da.intervals.map((iv) => iv.uniformPriceC),
  rtNodePriceC: rt.intervals.map((iv) => iv.nodePriceC[unit.node] ?? 0),
  rtUniformPriceC: rt.intervals.map((iv) => iv.uniformPriceC),
  startupCount: da.startups[unit.unitId] ?? 0,
});

const loadInputs: ResourceSettlementInput[] = loadIds.map((id, i) => ({
  resourceId: id,
  teamId: `售电商${i + 1}`,
  kind: 'LOAD',
  node: 3,
  contracts: contractsOf(id),
  daU: perLoadDaMwh.map((v) => U(v)),
  rtU: perLoadRtMwh.map((v) => U(v)),
  daNodePriceC: da.intervals.map((iv) => iv.uniformPriceC),
  daUniformPriceC: da.intervals.map((iv) => iv.uniformPriceC),
  rtNodePriceC: rt.intervals.map((iv) => iv.uniformPriceC),
  rtUniformPriceC: rt.intervals.map((iv) => iv.uniformPriceC),
  startupCount: 0,
}));

const settlement = settleDay([...coalUnits.map(genInputs), ...gasUnits.map(genInputs), ...loadInputs]);

// ── 5. 输出 ──
const line = (s = '') => console.log(s);
line('=== 全链路演练（54 主体 · 一个交付日）===\n');

line('【1】中长期基荷集中竞价');
line(`  成交 ${base.volume.toLocaleString()} MWh @ ${fmtPrice(base.priceC!)} 元/MWh`);
line(`  ${base.fills.length} 个资源有成交；未成交申报 买 ${base.unmatched.buy.toLocaleString()} / 卖 ${base.unmatched.sell.toLocaleString()}\n`);

const congested = rt.intervals.filter((iv) => iv.congested).length;
const started = Object.entries(da.startups).filter(([, n]) => n > 0);
line('【2】现货出清');
line(`  日前：负荷峰值 ${Math.max(...daLoadMw).toFixed(0)} MW，统一价 ${fmtPrice(Math.min(...da.intervals.map((i) => i.uniformPriceC)))} ~ ${fmtPrice(Math.max(...da.intervals.map((i) => i.uniformPriceC)))} 元/MWh`);
line(`  实时：负荷峰值 ${Math.max(...rtLoadMw).toFixed(0)} MW，统一价 ${fmtPrice(Math.min(...rt.intervals.map((i) => i.uniformPriceC)))} ~ ${fmtPrice(Math.max(...rt.intervals.map((i) => i.uniformPriceC)))} 元/MWh`);
line(`  阻塞时段 ${congested} 个（L23 顶到 11,900 MW 限额）；启动机组 ${started.length} 台（${started.map(([id]) => id).join(', ')}）`);
const peak = rt.intervals[72]!;
line(`  峰值节点电价：节点1 ${fmtPrice(peak.nodePriceC[1]!)} / 节点2 ${fmtPrice(peak.nodePriceC[2]!)} / 节点3 ${fmtPrice(peak.nodePriceC[3]!)}\n`);

line('【3】日结算（前 6 名）');
const genBills = settlement.bills.filter((b) => b.kind !== 'LOAD');
const loadBills = settlement.bills.filter((b) => b.kind === 'LOAD');

genBills.sort((a, b) => Number(b.totals.operatingProfitCents! - a.totals.operatingProfitCents!));
line('  发电商经营收益：');
for (const b of genBills.slice(0, 3)) {
  line(`    ${b.resourceId.padEnd(8)} 净收入 ${centsToYuanString(b.totals.marketNetCents).padStart(14)}  燃料 ${centsToYuanString(b.totals.fuelCostCents).padStart(12)}  收益 ${centsToYuanString(b.totals.operatingProfitCents!).padStart(12)}`);
}
line('  售电商综合平均购电成本：');
loadBills.sort((a, b) => (a.totals.avgPurchasePriceYuan ?? 0) - (b.totals.avgPurchasePriceYuan ?? 0));
for (const b of loadBills.slice(0, 3)) {
  line(`    ${b.resourceId.padEnd(8)} 净购电费用 ${centsToYuanString(b.totals.netPurchaseCostCents!).padStart(14)}  平均成本 ${(b.totals.avgPurchasePriceYuan ?? 0).toFixed(2)} 元/MWh`);
}

line('\n【4】资金池与闭环');
line(`  结构性偏差 ${centsToYuanString(-settlement.pools.structuralDeviationCents)}、量价不平衡 ${centsToYuanString(-settlement.pools.volumePriceImbalanceCents)}、回收 ${centsToYuanString(settlement.pools.genMidtermRecycleCents + settlement.pools.loadMidtermRecycleCents + settlement.pools.loadDaDeviationRecycleCents)} 元`);
line(`  全部资源市场净收支之和 = ${centsToYuanString(settlement.checks.marketBalanceCents)} → ${settlement.checks.balanced ? '✅ 账本平衡' : '❌ 不平衡'}`);

const totalRt = rt.intervals.reduce((s, iv) => s + iv.loadMw * 0.25, 0);
void totalRt;
void MWH;
void toMwh;
void fillOf;
