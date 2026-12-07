/**
 * M3 演练：一个完整交付日的日结算（账单分项 + 四项考核 + 分摊返还 + 闭环校验）。
 *
 * 现货出清（M4）尚未接入，本脚本用**合成**的日前/实时电量与电价，
 * 目的是把结算引擎的每个科目跑出真实量级，便于对照官方账单结构理解规则。
 *
 * 运行：pnpm --filter @pt/engine demo:settle
 */
import {
  MWH,
  RESOURCES,
  centsToYuanString,
  mwh,
  settleDay,
  toMwh,
  type ContractLot,
  type ResourceSettlementInput,
} from '../src/index.js';
import { LOAD_PROFILE_MWH } from '../src/config/loadCurve.js';

const INTERVALS = 96;
/** 两侧合约覆盖率相同（每笔卖出必有买入，市场合约必须净额为零），超配 125% 以触发超额回收 */
const CONTRACT_RATIO = 1.25;
/** 本例把系统缩成 3 台煤机 + 1 台燃机 + 1 个负荷（负荷 = 单负荷曲线 × 3，峰值 1,800 MW） */
const SCALE = 3;
const loadU = LOAD_PROFILE_MWH.map((v) => mwh(v * SCALE));
const totalU = loadU.reduce((a, b) => a + b, 0);

/** 合成电价：随负荷率二次上升，节点 2 略高于统一价（模拟输电阻塞） */
function uniformPrice(b: number): number {
  const ratio = loadU[b]! / Math.max(...loadU);
  return Math.round((300 + 170 * ratio * ratio) * 100); // 0.01 元/MWh
}

const daU = new Array<number>(INTERVALS).fill(0);
const rtU = new Array<number>(INTERVALS).fill(0);
const genShare = 3; // 由 3 台煤机均摊
for (let b = 0; b < INTERVALS; b++) {
  daU[b] = loadU[b]!; // 售电商按 100% 默认申报
  rtU[b] = loadU[b]!;
}

const daUniformPriceC = Array.from({ length: INTERVALS }, (_, b) => uniformPrice(b));
const rtUniformPriceC = Array.from({ length: INTERVALS }, (_, b) => uniformPrice(b));
const coalNodePrice = (b: number, offset: number) => daUniformPriceC[b]! + offset;

function coalContracts(ratio: number): ContractLot[] {
  const lots: ContractLot[] = [];
  for (let b = 0; b < INTERVALS; b++) {
    const q = Math.round((loadU[b]! / genShare) * ratio);
    if (q > 0) lots.push({ interval: b, qtyU: q, priceC: 38_000, naturalSign: 1 });
  }
  return lots;
}

const zero = () => new Array<number>(INTERVALS).fill(0);

const coals: ResourceSettlementInput[] = [0, 1, 2].map((i) => ({
  resourceId: `煤机${i + 1}`,
  teamId: `发电商${i + 1}`,
  kind: 'COAL',
  node: 2,
  contracts: coalContracts(CONTRACT_RATIO),
  daU: loadU.map((v) => Math.round(v / genShare)),
  rtU: loadU.map((v) => Math.round(v / genShare)),
  daNodePriceC: Array.from({ length: INTERVALS }, (_, b) => coalNodePrice(b, 8)),
  daUniformPriceC,
  rtNodePriceC: Array.from({ length: INTERVALS }, (_, b) => coalNodePrice(b, 8)),
  rtUniformPriceC,
  startupCount: i === 1 ? 1 : 0, // 演示：煤机2 当日新启动一次（初始开机的机组不计启动）
}));

const gas: ResourceSettlementInput = {
  resourceId: '燃机1',
  teamId: '发电商4',
  kind: 'GAS',
  node: 1,
  contracts: [],
  daU: zero(),
  rtU: zero(), // 本例未开机
  daNodePriceC: daUniformPriceC.map((p) => p + 4),
  daUniformPriceC,
  rtNodePriceC: rtUniformPriceC.map((p) => p + 4),
  rtUniformPriceC,
  startupCount: 0,
};

const loads: ResourceSettlementInput[] = [0, 1].map((i) => {
  const myLoad = loadU.map((v) => Math.round(v / 2));
  const lots: ContractLot[] = myLoad.map((q, b) => ({
    interval: b,
    qtyU: Math.round(q * CONTRACT_RATIO),
    priceC: 38_500,
    naturalSign: 1 as const,
  }));
  return {
    resourceId: `负荷${i + 1}`,
    teamId: `售电商${i + 1}`,
    kind: 'LOAD',
    node: 3,
    contracts: lots,
    daU: myLoad,
    rtU: myLoad,
    daNodePriceC: daUniformPriceC,
    daUniformPriceC,
    rtNodePriceC: rtUniformPriceC,
    rtUniformPriceC,
    startupCount: 0,
  };
});

const out = settleDay([...coals, gas, ...loads]);

const line = (s = '') => console.log(s);
line('=== 日结算演练（合成现货数据）===\n');
line(`两侧合约覆盖率均 ${CONTRACT_RATIO * 100}%（超出 120% 上限 → 触发超额收益回收）`);
line(`系统日电量 ${(toMwh(totalU) / 1e3).toFixed(1)} 千 MWh，负荷峰值 ${((Math.max(...loadU) / MWH) * 4).toFixed(0)} MW`);
line(`机组：3×煤机（600 MW，节点 2，节点价 +8 元）、1×燃机（未开机）；负荷 2 个（节点 3）\n`);

const CAT_LABEL: Record<string, string> = {
  CONTRACT_ENERGY: '中长期原价合同电费',
  NODE_SPREAD: '中长期节点价差电费',
  DA_DEVIATION: '日前偏差电费',
  RT_DEVIATION: '实时偏差电费',
  COAL_K_DIRECT: '煤机k机制·直接',
  COAL_K_ALLOC: '煤机k机制·剩余分摊',
  GEN_MIDTERM_RECYCLE: '发电商中长期收益回收',
  LOAD_MIDTERM_RECYCLE: '售电商中长期收益回收',
  LOAD_DA_DEVIATION_RECYCLE: '售电商日前偏差回收',
  RECYCLE_RETURN: '回收返还',
  STARTUP_COMPENSATION: '启动补偿',
  STARTUP_COMPENSATION_ALLOC: '启动补偿分摊',
  STRUCTURAL_DEVIATION: '结构性偏差分摊',
  VOLUME_PRICE_IMBALANCE: '量价不平衡分摊',
};

for (const b of out.bills) {
  line(`── ${b.resourceId}（${b.kind}）──`);
  for (const it of b.items) {
    if (it.amountCents === 0n) continue;
    line(`   ${(CAT_LABEL[it.category] ?? it.category).padEnd(18, '　')} ${centsToYuanString(it.amountCents).padStart(14)}`);
  }
  line(
    `   ${'应收 / 应付'.padEnd(18, '　')} ${centsToYuanString(b.totals.receivableCents).padStart(14)} / ${centsToYuanString(
      b.totals.payableCents,
    )}`,
  );
  line(`   ${'市场净额'.padEnd(18, '　')} ${centsToYuanString(b.totals.marketNetCents).padStart(14)}`);
  if (b.totals.operatingProfitCents !== null) {
    line(
      `   ${'燃料成本 / 启停'.padEnd(18, '　')} ${centsToYuanString(b.totals.fuelCostCents)} / ${centsToYuanString(
        b.totals.startupCostCents,
      )}`,
    );
    line(`   ${'经营收益'.padEnd(18, '　')} ${centsToYuanString(b.totals.operatingProfitCents).padStart(14)}`);
  }
  if (b.totals.netPurchaseCostCents !== null) {
    line(`   ${'净购电费用'.padEnd(18, '　')} ${centsToYuanString(b.totals.netPurchaseCostCents).padStart(14)}`);
    line(
      `   ${'综合平均购电成本'.padEnd(18, '　')} ${b.totals.avgPurchasePriceYuan?.toFixed(2)} 元/MWh（实时 ${b.totals.rtDayMwh.toFixed(
        1,
      )} MWh）`,
    );
  }
  line();
}

line('=== 资金池 ===');
line(`  煤机k机制直接回收     ${centsToYuanString(out.pools.coalKDirectCents)} 元`);
line(`  煤机k机制剩余分摊     ${centsToYuanString(out.pools.coalKAllocCents)} 元`);
line(`  结构性偏差（净收付） ${centsToYuanString(-out.pools.structuralDeviationCents)} 元`);
line(`  发电商中长期回收     ${centsToYuanString(out.pools.genMidtermRecycleCents)} 元`);
line(`  售电商中长期回收     ${centsToYuanString(out.pools.loadMidtermRecycleCents)} 元`);
line(`  售电商日前偏差回收   ${centsToYuanString(out.pools.loadDaDeviationRecycleCents)} 元`);
line(`  启动补偿             ${centsToYuanString(out.pools.startupCompensationCents)} 元`);
line(`  量价不平衡（净额）   ${centsToYuanString(-out.pools.volumePriceImbalanceCents)} 元`);
line();
line(`基准价：煤炭 ${out.benchmarks.coalYuanPerMwh?.toFixed(2) ?? '—'} / 负荷 ${out.benchmarks.loadYuanPerMwh?.toFixed(2) ?? '—'} 元/MWh`);
line(
  `闭环校验：全部资源市场净收支之和 = ${centsToYuanString(out.checks.marketBalanceCents)} 元 → ${
    out.checks.balanced ? '✅ 账本平衡' : '❌ 不平衡'
  }`,
);

void RESOURCES;
