/**
 * 赛前分析工具：在当前这套（固定 seed 的）市场里跑多组申报对照，看经营收益怎么变。
 *
 * 运行：pnpm --filter @pt/api exec tsx src/analyze.ts
 */
import {
  clearBaseAuction,
  RollingMarket,
  type Declaration,
} from '@pt/engine';
import {
  buildFleet,
  createSession,
  rollingResources,
  runDay,
  botGenBid,
  coalId,
  gasId,
  type SessionState,
} from './scenario.js';
import { DEFAULT_BIDS } from '@pt/engine';

const clamp = (x: number) => Math.min(8_000, Math.max(2_000, Math.round(x)));

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Variant {
  name: string;
  /** 煤机基荷报价整体平移（元/MWh） */
  coalShift?: number;
  /** 煤机第 4、5 段价格改成指定值（元/MWh） */
  coalTailPrice?: number;
  /** 是否完全不参与基荷 */
  skipBase?: boolean;
  /** 日前报价改用「成本型」 */
  daCost?: boolean;
}

const lastDetails = new Map<string, { rtDay: number; net: number; exempt: boolean; recycle: number; contractFee: number }>();

interface Outcome {
  baseVolume: number;
  basePrice: number;
  coalFill: number;
  gasFill: number;
  daAvg: number;
  rtAvg: number;
  coalNodeAvg: number;
  profit: bigint;
  rank: number;
  genCount: number;
}

function run(v: Variant): Outcome {
  const s: SessionState = createSession('GEN');
  const quota: Record<string, number> = {};
  for (const d of s.declarations.values()) {
    quota[d.resourceId] = d.resourceId.startsWith('负荷') ? 17_280 : d.resourceId.startsWith('煤机') ? 14_400 : 9_600;
  }

  if (v.skipBase) {
    s.declarations.delete(coalId(1));
    s.declarations.delete(gasId(1));
  } else {
    const d = s.declarations.get(coalId(1))! as Declaration;
    d.segments = d.segments.map((seg, i) => {
      let p = seg.priceX10;
      if (v.coalShift) p += v.coalShift * 10;
      if (v.coalTailPrice !== undefined && i >= 3) p = v.coalTailPrice * 10;
      return { ...seg, priceX10: clamp(p) };
    });
    // 保证严格递增
    for (let i = 1; i < d.segments.length; i++) {
      if (d.segments[i]!.priceX10 <= d.segments[i - 1]!.priceX10) d.segments[i]!.priceX10 = d.segments[i - 1]!.priceX10 + 10;
    }
  }

  if (v.daCost) {
    const rnd = mulberry32(99);
    s.genBids.set(coalId(1), botGenBid(coalId(1), 'COAL', rnd));
    s.genBids.set(gasId(1), botGenBid(gasId(1), 'GAS', rnd));
  }

  s.baseResult = clearBaseAuction({ declarations: [...s.declarations.values()], quotaRemainingMwh: quota });
  s.market = new RollingMarket({
    sessionId: 'ANALYZE',
    resources: rollingResources(),
    publishedPosition: () => 0,
    flipCooldownSec: 0,
  });
  const day = runDay(s);

  const coalBill = day.my.bills.find((b) => b.resourceId === coalId(1));
  const get = (c: string) => Number(coalBill?.items.find((i) => i.category === c)?.amountCents ?? 0);
  lastDetails.set(v.name === undefined ? '' : (v as Variant).name ?? '', {
    rtDay: coalBill?.totals.rtDayMwh ?? 0,
    net: s.baseResult!.fills.find((f) => f.resourceId === coalId(1))?.qty ?? 0,
    exempt: (s.baseResult!.fills.find((f) => f.resourceId === coalId(1))?.qty ?? 0) <= 2_880,
    recycle: -get('GEN_MIDTERM_RECYCLE'),
    contractFee: get('CONTRACT_ENERGY'),
  });
  const fillOf = (id: string) => s.baseResult!.fills.find((f) => f.resourceId === id)?.qty ?? 0;
  const my = day.my;
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

  return {
    baseVolume: s.baseResult.volume,
    basePrice: (s.baseResult.priceC ?? 0) / 100,
    coalFill: fillOf(coalId(1)),
    gasFill: fillOf(gasId(1)),
    daAvg: avg(day.da.intervals.map((i) => i.uniformPriceC / 100)),
    rtAvg: avg(day.rt.intervals.map((i) => i.uniformPriceC / 100)),
    coalNodeAvg: avg(day.da.intervals.map((i) => (i.nodePriceC[2] ?? 0) / 100)),
    profit: my.teamProfitCents ?? 0n,
    rank: my.rank ?? 0,
    genCount: day.ranking.gens.length,
  };
}

const variants: Variant[] = [
  { name: '① 现行申报（什么也不改）' },
  { name: '② 完全不参与基荷', skipBase: true },
  { name: '③ 煤机尾段压到 410（多卖量）', coalTailPrice: 410 },
  { name: '④ 煤机尾段压到 400', coalTailPrice: 400 },
  { name: '⑤ 煤机整条曲线 −20 元', coalShift: -20 },
  { name: '⑥ 煤机整条曲线 +20 元', coalShift: 20 },
  { name: '⑦ 日前改报成本型曲线', daCost: true },
  { name: '⑧ 尾段 410 + 日前成本型', coalTailPrice: 410, daCost: true },
];

const rows = variants.map((v) => ({ v, o: run(v) }));

const pad = (s: string | number, n: number) => String(s).padStart(n);
console.log('=== 赛前对照（同一市场、同一 seed，只改本队申报）===\n');
console.log(
  pad('方案', 26) + pad('基荷出清价', 12) + pad('煤机成交', 10) + pad('燃机成交', 10) +
    pad('日前均价', 10) + pad('实时均价', 10) + pad('节点2均价', 11) + pad('经营收益(万)', 14) + pad('排名', 8),
);
for (const { v, o } of rows) {
  console.log(
    pad(v.name, 24) +
      pad(o.basePrice.toFixed(2), 13) +
      pad(o.coalFill, 10) +
      pad(o.gasFill, 10) +
      pad(o.daAvg.toFixed(1), 11) +
      pad(o.rtAvg.toFixed(1), 11) +
      pad(o.coalNodeAvg.toFixed(1), 11) +
      pad((Number(o.profit) / 1e6).toFixed(1), 14) +
      pad(`${o.rank}/${o.genCount}`, 8),
  );
}

// 明细：煤机1 的合约比例与考核
console.log('\n=== 煤机1 的合约比例与考核明细 ===');
for (const { v, o } of rows) {
  const s2 = lastDetails.get(v.name)!;
  console.log(
    pad(v.name, 24) +
      pad(`RT发电 ${s2.rtDay.toFixed(0)} MWh`, 18) +
      pad(`净合同 ${s2.net.toFixed(0)}`, 14) +
      pad(`覆盖率 ${((s2.net / Math.max(1, s2.rtDay)) * 100).toFixed(0)}%`, 12) +
      pad(s2.exempt ? '低仓豁免' : '—', 12) +
      pad(`回收 ${(s2.recycle / 100).toFixed(1)} 元`, 16) +
      pad(`合同电费 ${(s2.contractFee / 100 / 1e4).toFixed(1)} 万`, 18),
  );
}

// 成本锚
const { byId } = buildFleet();
console.log('\n=== 自己的成本锚（元/MWh）===');
for (const id of [coalId(1), gasId(1)]) {
  const kind = id.startsWith('煤机') ? 'COAL' : 'GAS';
  const u = byId.get(id)!.unit;
  const pts = [u.minMw, (u.minMw + u.maxMw) / 2, u.maxMw];
  console.log(
    `${id}: ` +
      pts
        .map((mw) => {
          const f = kind === 'COAL' ? 10 + 0.22 * mw + 0.0002 * mw * mw : 500 + 162 * mw + 0.06 * mw * mw;
          const price = kind === 'COAL' ? 1_000 : 2.3;
          const mc = (kind === 'COAL' ? 0.22 + 0.0004 * mw : 162 + 0.12 * mw) * price;
          return `${mw.toFixed(0)}MW: 边际 ${mc.toFixed(0)} / 平均 ${((f * price) / mw).toFixed(0)}`;
        })
        .join('   '),
  );
}
console.log('\n公告默认报价：煤机 300/310/320/340/350，燃机 390/400/405/415/425');
void DEFAULT_BIDS;
