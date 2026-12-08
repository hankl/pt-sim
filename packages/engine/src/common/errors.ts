export type RuleErrorCode =
  | 'SEG_COUNT'
  | 'SEG_QTY_STEP'
  | 'SEG_QTY_MIN'
  | 'SEG_PRICE_RANGE'
  | 'SEG_PRICE_STEP'
  | 'SEG_ORDER'
  | 'TOTAL_QTY_MIN'
  | 'QUOTA_EXCEEDED'
  | 'DIRECTION_LOCKED'
  | 'SESSION_NOT_OPEN'
  | 'PHASE_INVALID'
  | 'SIDE_MISMATCH'
  | 'SELF_TRADE'
  // 滚动撮合单笔订单
  | 'QTY_MIN'
  | 'QTY_STEP'
  | 'PRICE_RANGE'
  | 'PRICE_STEP'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_NOT_CANCELLABLE'
  | 'BLOCK_INVALID'
  | 'UNKNOWN_RESOURCE';

export interface RuleViolation {
  code: RuleErrorCode;
  message: string;
  resourceId?: string;
  segIndex?: number;
  /** 便于前端直接提示「当前最多可报」 */
  maxAllowed?: number;
}

export class RuleError extends Error {
  readonly code: RuleErrorCode | 'MULTIPLE';
  readonly violations: RuleViolation[];

  constructor(violations: RuleViolation[]) {
    super(violations.map((v) => `[${v.code}] ${v.message}`).join('; '));
    this.name = 'RuleError';
    this.violations = violations;
    this.code = violations.length === 1 ? violations[0]!.code : 'MULTIPLE';
  }
}
