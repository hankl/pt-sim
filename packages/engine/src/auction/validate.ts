import { BASE_AUCTION } from '../config/params.js';
import type { RuleViolation } from '../common/errors.js';
import type { Declaration } from '../common/types.js';

/**
 * 集中竞价申报校验（指南表 5 + 公告三（一））。
 * 空段（qty = 0）不参与段数/段序校验，对应「未使用的报价段留空」。
 */
export function validateBaseDeclaration(
  decl: Declaration,
  quotaRemainingMwh: number,
): RuleViolation[] {
  const v: RuleViolation[] = [];
  const segs = decl.segments.filter((s) => s.qty !== 0);
  const rid = decl.resourceId;

  if (segs.length < 1 || segs.length > BASE_AUCTION.maxSegments) {
    v.push({ code: 'SEG_COUNT', message: `申报段数须为 1~${BASE_AUCTION.maxSegments}，当前 ${segs.length}`, resourceId: rid });
  }

  segs.forEach((s, i) => {
    if (!Number.isInteger(s.qty) || s.qty < BASE_AUCTION.minSegQtyMwh) {
      v.push({
        code: 'SEG_QTY_STEP',
        message: `第 ${i + 1} 段电量须为 ${BASE_AUCTION.minSegQtyMwh} MWh 的整数倍（步长 ${BASE_AUCTION.qtyStepMwh}）`,
        resourceId: rid,
        segIndex: i,
      });
    }
    if (!Number.isInteger(s.priceX10) || s.priceX10 < BASE_AUCTION.priceMinX10 || s.priceX10 > BASE_AUCTION.priceMaxX10) {
      v.push({
        code: 'SEG_PRICE_RANGE',
        message: `第 ${i + 1} 段价格须在 ${BASE_AUCTION.priceMinX10 / 10}~${BASE_AUCTION.priceMaxX10 / 10} 元/MWh 且步长 0.1`,
        resourceId: rid,
        segIndex: i,
      });
    }
  });

  for (let i = 1; i < segs.length; i++) {
    const prev = segs[i - 1]!.priceX10;
    const cur = segs[i]!.priceX10;
    const ok = decl.side === 'SELL' ? cur > prev : cur < prev;
    if (!ok) {
      v.push({
        code: 'SEG_ORDER',
        message: `第 ${i + 1} 段价格未${decl.side === 'SELL' ? '严格递增' : '严格递减'}`,
        resourceId: rid,
        segIndex: i,
      });
    }
  }

  const total = segs.reduce((s, x) => s + x.qty, 0);
  if (total < BASE_AUCTION.minTotalQtyMwh) {
    v.push({
      code: 'TOTAL_QTY_MIN',
      message: `本资源申报合计须 ≥ ${BASE_AUCTION.minTotalQtyMwh} MWh，当前 ${total}`,
      resourceId: rid,
    });
  }
  if (total > quotaRemainingMwh) {
    v.push({
      code: 'QUOTA_EXCEEDED',
      message: `申报合计 ${total} MWh 超过剩余额度 ${quotaRemainingMwh} MWh`,
      resourceId: rid,
      maxAllowed: quotaRemainingMwh,
    });
  }
  return v;
}
