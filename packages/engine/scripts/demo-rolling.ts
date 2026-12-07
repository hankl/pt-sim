/**
 * M2 演练：复现《操作指南》第 3 章的四小时滚动撮合教学场次
 * （08:00—12:00 一买一卖各 16 MWh → 净增 0；12:00—16:00 成交 40 MWh → 每 15min +2.5）。
 *
 * 运行：pnpm --filter @pt/engine demo:rolling
 */
import {
  MWH,
  RollingMarket,
  addCurves,
  baseContractCurve,
  fmtPrice,
  mwh,
  rollingContractCurve,
  toMwh,
  type QtyU,
  type RollingResource,
} from '../src/index.js';

const BLOCK_08_12 = 2;
const BLOCK_12_16 = 3;

const resources: RollingResource[] = [
  { resourceId: '煤A', teamId: 'GEN1', kind: 'COAL' },
  { resourceId: '燃A', teamId: 'GEN1', kind: 'GAS' },
  { resourceId: '煤B', teamId: 'GEN2', kind: 'COAL' },
  { resourceId: '燃B', teamId: 'GEN2', kind: 'GAS' },
  { resourceId: '荷X', teamId: 'RET1', kind: 'LOAD' },
  { resourceId: '荷Y', teamId: 'RET2', kind: 'LOAD' },
];
const kindOf = new Map(resources.map((r) => [r.resourceId, r.kind]));

// 前序场次（基荷集中竞价）已正式发布的成交量（正数，方向由资源类型决定）
const baseVolumes: Record<string, number> = {
  煤A: 3_200, // 教学例：煤机卖出 3,200 → 08—12 分到 533.333
  燃A: 0,
  煤B: 8_000,
  燃B: 0,
  荷X: 12_000, // 教学例：负荷买入 12,000 → 每小时 500、每 15min 125
  荷Y: 6_000,
};

/** 合约曲线符号约定：买正卖负（与指南表 10 一致） */
const naturalSign = (rid: string) => (kindOf.get(rid) === 'LOAD' ? 1 : -1);

const publishedCurve = (rid: string, sign = naturalSign(rid)): QtyU[] =>
  baseContractCurve(mwh(baseVolumes[rid] ?? 0)).map((v) => v * sign);

/** 额度引擎里的 Q0：始终为正的「顺向净仓位」 */
const publishedBlock = (rid: string, blockNo: number) =>
  publishedCurve(rid, 1)
    .slice(blockNo * 16, blockNo * 16 + 16)
    .reduce((a, b) => a + b, 0);

const market = new RollingMarket({
  sessionId: 'C1-教学02',
  resources,
  publishedPosition: publishedBlock,
  flipCooldownSec: 180,
});

let clock = Date.UTC(2027, 0, 3, 8, 0, 0);
const t = () => (clock += 1_000);
const log = (...xs: unknown[]) => console.log(...xs);

log('=== 四小时滚动撮合 · M2 演练（08:00—12:00）===\n');
log(`煤A 前序净仓位：08—12 段 ${toMwh(publishedBlock('煤A', BLOCK_08_12)).toFixed(3)} MWh`);
log(
  `  单四小时额度 2,400 MWh → 当前最多可报 ${
    market.quota('煤A', BLOCK_08_12).maxForwardOrderMwh
  } MWh（2,400 − 533.333，向上取整到 1 MWh 步长）\n`,
);

// ① 煤机挂卖 32 MWh @ 340
const sell = market.submit({ resourceId: '煤A', blockNo: BLOCK_08_12, priceX10: 3_400, qty: 32, nowMs: t() });
log(`① 煤A 卖 32 MWh @ 340.0 → ${sell.trades.length ? '成交' : '挂单'}，余 ${sell.order.qty - sell.order.filled} MWh`);

// ② 售电商买 16 MWh @ 350 → 按在簿价 340 成交
const buy = market.submit({ resourceId: '荷X', blockNo: BLOCK_08_12, priceX10: 3_500, qty: 16, nowMs: t() });
log(`② 荷X 买 16 MWh @ 350.0 → 成交 ${buy.trades[0]!.qty} MWh @ ${fmtPrice(buy.trades[0]!.priceC)}（在簿价，不是 350）`);
log(`   煤A 卖单剩 16 MWh；盘口卖侧 ${JSON.stringify(market.depth(BLOCK_08_12).asks)}\n`);

// ③ 煤机换向（煤+燃一起切，撤销剩余挂单）
const t0 = t();
const flipGen = market.flipDirection('GEN1', BLOCK_08_12, t0);
const cancelled = flipGen.filter((e) => e.type === 'ORDER_CANCELLED') as Array<{ orderId: string; releasedQty: number }>;
log(`③ GEN1 换向买入 → 撤销挂单 ${cancelled.map((c) => `${c.orderId}(释放 ${c.releasedQty})`).join(', ')}`);
log(`   已成交 16 MWh 保留；煤A 可买回额度 ${market.quota('煤A', BLOCK_08_12).maxReverseOrderMwh} MWh（= 前序净仓位 533）`);
log(`   换向冷却 180s（本例每次换向后 180s 内不可再切）\n`);

// ④ 售电商换向转卖
market.flipDirection('RET1', BLOCK_08_12, t());
const sellBack = market.submit({ resourceId: '荷X', blockNo: BLOCK_08_12, priceX10: 3_450, qty: 16, nowMs: t() });
log(`④ 荷X 转卖 16 MWh @ 345.0 → ${sellBack.trades.length ? '成交' : '挂单待成交'}`);

// ⑤ 煤机买回 → 成交价取被动方（荷X 的 345）
const buyBack = market.submit({ resourceId: '煤A', blockNo: BLOCK_08_12, priceX10: 3_500, qty: 16, nowMs: t() });
log(`⑤ 煤A 买回 16 MWh @ 350.0 → 成交 ${buyBack.trades[0]!.qty} MWh @ ${fmtPrice(buyBack.trades[0]!.priceC)}（= 荷X 挂的 345）`);
const qA = market.quota('煤A', BLOCK_08_12);
log(`   煤A：正向成交 ${qA.filledForward}、反向成交 ${qA.filledReverse} → 净仓位 ${toMwh(qA.netU).toFixed(3)} MWh（较前序未变）\n`);

// ⑥ 另一个时段：12:00—16:00 成交 40 MWh @ 355
market.submit({ resourceId: '煤B', blockNo: BLOCK_12_16, priceX10: 3_550, qty: 40, nowMs: t() });
const t3 = market.submit({ resourceId: '荷Y', blockNo: BLOCK_12_16, priceX10: 3_600, qty: 40, nowMs: t() });
log(`⑥ 12:00—16:00：煤B 卖 40 @ 355，荷Y 买 40 @ 360 → 成交 @ ${fmtPrice(t3.trades[0]!.priceC)}\n`);

log('=== 正式发布后的合同曲线（逐 15min，买正卖负）===');
for (const rid of ['煤A', '荷X', '荷Y']) {
  const baseCurve = publishedCurve(rid);
  let delta = new Array<QtyU>(96).fill(0);
  for (const tr of market.trades()) {
    if (tr.sellResourceId === rid) {
      const c = rollingContractCurve(mwh(tr.qty), tr.blockNo);
      delta = addCurves(delta, c.map((v) => -v));
    }
    if (tr.buyResourceId === rid) {
      const c = rollingContractCurve(mwh(tr.qty), tr.blockNo);
      delta = addCurves(delta, c);
    }
  }
  const after = addCurves(baseCurve, delta);
  const nz = delta.map((v, i) => [i, v] as const).filter(([, v]) => v !== 0);
  log(
    `  ${rid}: 前序 ${toMwh(baseCurve.reduce((a, b) => a + b, 0))} MWh → 发布后 ${toMwh(
      after.reduce((a, b) => a + b, 0),
    )} MWh；${nz.length ? `变动 ${nz.length} 点，每点 ${(nz[0]![1] / MWH).toFixed(4)} MWh（首点 ${nz[0]![0]}）` : '无变动'}`,
  );
}

log('\n=== 全场成交明细（每笔保留原价与方向）===');
for (const tr of market.trades()) {
  log(
    `  标的${tr.blockNo}  买 ${tr.buyResourceId} ← 卖 ${tr.sellResourceId}  ${String(tr.qty).padStart(3)} MWh @ ${fmtPrice(
      tr.priceC,
    )}  主动方=${tr.takerSide}`,
  );
}
