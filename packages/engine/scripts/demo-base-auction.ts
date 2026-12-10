/**
 * M1 冒烟演练：54 个主体（27 发电商 + 27 售电商）跑一场中长期基荷集中竞价。
 *
 * 目的有两个：
 *  1) 在真实规模（54 资源 × 5 段）下验证撮合、额度、曲线、金额全链路；
 *  2) 用「按边际成本报价」的 Bot 市场给出一份基准出清价，
 *     让你在真实比赛前对「合理的基荷价是多少」有量级感。
 *
 * 运行：pnpm --filter @pt/engine demo
 */
import {
  BASE_AUCTION,
  RESOURCES,
  SYSTEM,
  baseContractCurve,
  clearBaseAuction,
  fmtPrice,
  fmtYuan,
  marginalCostYuanPerMwh,
  moneyCents,
  mwh,
  toMwh,
  type Declaration,
  type Fill,
} from '../src/index.js';

/** 可复现随机源 */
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

/** 把 0.1 元/MWh 整数价钳到申报区间 */
const clampPriceX10 = (p: number) =>
  Math.min(BASE_AUCTION.priceMaxX10, Math.max(BASE_AUCTION.priceMinX10, Math.round(p * 10)));

interface Participant {
  id: string;
  kind: 'COAL' | 'GAS' | 'LOAD';
  declaration: Declaration;
}

/** 煤机：按分段边际成本报价（真实成本 + 少量加价），全额申报额度 */
function coalBot(id: string): Participant {
  const { dayQuotaMwh } = RESOURCES.COAL;
  // 600 MW 全天 → 14,400 MWh，按出力均分 5 段，每段 2,880 MWh
  const segMw = [240, 330, 420, 510, 600];
  const segments = segMw.map((mw, i) => {
    const from = i === 0 ? 240 : segMw[i - 1]!;
    const avgMw = (from + mw) / 2;
    const priceYuan = marginalCostYuanPerMwh('COAL', avgMw) * jitter(1.05, 0.06);
    // 权重与为 5，保证合计恰好等于全天额度 14,400 MWh
    const weight = [0.9, 1.1, 1, 1, 1][i]!;
    const qty = Math.round((dayQuotaMwh / 5) * weight);
    return { qty, priceX10: clampPriceX10(priceYuan) };
  });
  // 严格递增兜底
  for (let i = 1; i < segments.length; i++) {
    if (segments[i]!.priceX10 <= segments[i - 1]!.priceX10) {
      segments[i]!.priceX10 = Math.min(BASE_AUCTION.priceMaxX10, segments[i - 1]!.priceX10 + 10);
    }
  }
  return { id, kind: 'COAL', declaration: { resourceId: id, side: 'SELL', segments } };
}

/** 燃机：成本明显高于煤机，只在高峰有竞争力的价位挂小额 */
function gasBot(id: string): Participant {
  const segMw = [80, 160, 240, 320, 400];
  const segments = segMw.map((mw, i) => {
    const from = i === 0 ? 80 : segMw[i - 1]!;
    const avgMw = (from + mw) / 2;
    const priceYuan = marginalCostYuanPerMwh('GAS', avgMw) * jitter(1.02, 0.05);
    return { qty: 300, priceX10: clampPriceX10(priceYuan) };
  });
  for (let i = 1; i < segments.length; i++) {
    if (segments[i]!.priceX10 <= segments[i - 1]!.priceX10) {
      segments[i]!.priceX10 = Math.min(BASE_AUCTION.priceMaxX10, segments[i - 1]!.priceX10 + 10);
    }
  }
  return { id, kind: 'GAS', declaration: { resourceId: id, side: 'SELL', segments } };
}

/**
 * 售电商：全天需求 ≈ 11,387.3 MWh，按「预期现货价 ± 溢价」报 5 段递减价。
 * 这里用 5 段覆盖 60%~110% 的需求，模拟理性买方的价格阶梯。
 */
function loadBot(id: string): Participant {
  const expectedSpot = 395 + rand() * 70; // 对当日现货价的私人判断（现货约在 350~460 区间）
  const totalWanted = 11_387.3 * (0.95 + rand() * 0.15);
  const ratios = [0.35, 0.25, 0.2, 0.12, 0.08];
  const segments = ratios.map((r, i) => ({
    qty: Math.max(1, Math.round((totalWanted * r) / 1)),
    priceX10: clampPriceX10(expectedSpot * (1.12 - i * 0.06)),
  }));
  for (let i = 1; i < segments.length; i++) {
    if (segments[i]!.priceX10 >= segments[i - 1]!.priceX10) {
      segments[i]!.priceX10 = Math.max(BASE_AUCTION.priceMinX10, segments[i - 1]!.priceX10 - 10);
    }
  }
  return { id, kind: 'LOAD', declaration: { resourceId: id, side: 'BUY', segments } };
}

const participants: Participant[] = [
  ...Array.from({ length: SYSTEM.teamsPerSide }, (_, i) => coalBot(`煤机-${String(i + 1).padStart(2, '0')}`)),
  ...Array.from({ length: SYSTEM.teamsPerSide }, (_, i) => gasBot(`燃机-${String(i + 1).padStart(2, '0')}`)),
  ...Array.from({ length: SYSTEM.teamsPerSide }, (_, i) => loadBot(`负荷-${String(i + 1).padStart(2, '0')}`)),
];

const quota: Record<string, number> = {};
for (const p of participants) quota[p.id] = RESOURCES[p.kind].dayQuotaMwh;

const result = clearBaseAuction({ declarations: participants.map((p) => p.declaration), quotaRemainingMwh: quota });

const kindOf = new Map(participants.map((p) => [p.id, p.kind]));
const byKind = (k: string) => result.fills.filter((f: Fill) => kindOf.get(f.resourceId) === k);
const sumQty = (xs: Fill[]) => xs.reduce((s, f) => s + f.qty, 0);

console.log('=== 中长期基荷集中竞价 · M1 演练 ===\n');
const sellerCount = participants.filter((p) => p.declaration.side === 'SELL').length;
console.log(`申报：煤机 ${SYSTEM.teamsPerSide} / 燃机 ${SYSTEM.teamsPerSide} / 负荷 ${SYSTEM.teamsPerSide} → 卖方 ${sellerCount} 个资源、买方 ${participants.length - sellerCount} 个资源`);
console.log(`成交总量：${result.volume.toLocaleString()} MWh`);
console.log(`统一出清价：${fmtPrice(result.priceC!)} 元/MWh`);
console.log(`  购方边际价 ${result.buyMarginalX10! / 10} / 售方边际价 ${result.sellMarginalX10! / 10}`);
console.log(`  边际档：买 ${JSON.stringify(result.marginal.buy)}`);
console.log(`          卖 ${JSON.stringify(result.marginal.sell)}`);
console.log(`未成交申报：买 ${result.unmatched.buy.toLocaleString()} / 卖 ${result.unmatched.sell.toLocaleString()}\n`);

console.log('按资源类型汇总：');
for (const k of ['COAL', 'GAS', 'LOAD'] as const) {
  const fills = byKind(k);
  const q = sumQty(fills);
  const amount = fills.reduce((s, f) => s + moneyCents(mwh(f.qty), f.priceC), 0n);
  console.log(
    `  ${k.padEnd(4)} 成交 ${q.toLocaleString().padStart(7)} MWh  (${fills.length}/${SYSTEM.teamsPerSide} 个资源有成交)  金额 ${fmtYuan(amount)} 元`,
  );
}

const coalRevenue = byKind('COAL').reduce((s, f) => s + moneyCents(mwh(f.qty), f.priceC), 0n);
const coalAvgPrice = Number(coalRevenue) / 100 / Math.max(1, sumQty(byKind('COAL')));
console.log(`\n煤机加权成交价 ≈ ${coalAvgPrice.toFixed(2)} 元/MWh`);
console.log(`对照：煤机 240 MW 处平均成本 309.67、600 MW 处 356.67；边际成本 316~460`);

const sampled = byKind('LOAD')[0];
if (sampled) {
  const curve = baseContractCurve(mwh(sampled.qty));
  console.log(
    `\n示例合约曲线（${sampled.resourceId}，成交 ${sampled.qty.toLocaleString()} MWh）：` +
      `每小时 ${toMwh(curve.slice(0, 4).reduce((a, b) => a + b, 0)).toFixed(3)} MWh，` +
      `每 15min ${toMwh(curve[0]!).toFixed(4)} MWh`,
  );
}
