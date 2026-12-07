import { FUEL, UNIT_TECH } from '../config/params.js';

export type FuelKind = 'COAL' | 'GAS';

/** 燃料消耗（tce/h 或 Nm3/h），仅在线状态适用 */
export function fuelPerHour(kind: FuelKind, pMw: number): number {
  const f = FUEL[kind];
  return f.a + f.b * pMw + f.c * pMw * pMw;
}

/** 燃料成本（元/小时）；停机出力为 0 时不计 */
export function fuelCostYuanPerHour(kind: FuelKind, pMw: number): number {
  if (pMw <= 0) return 0;
  return fuelPerHour(kind, pMw) * FUEL[kind].priceYuanPerUnit;
}

/** 时段燃料成本（元），hours 为时段长度 */
export function fuelCostYuan(kind: FuelKind, pMw: number, hours: number): number {
  return fuelCostYuanPerHour(kind, pMw) * hours;
}

/** 边际燃料成本（元/MWh）—— 报价决策的核心锚点 */
export function marginalCostYuanPerMwh(kind: FuelKind, pMw: number): number {
  const f = FUEL[kind];
  return (f.b + 2 * f.c * pMw) * f.priceYuanPerUnit;
}

/** 平均燃料成本（元/MWh） */
export function averageCostYuanPerMwh(kind: FuelKind, pMw: number): number {
  if (pMw <= 0) return 0;
  return fuelCostYuanPerHour(kind, pMw) / pMw;
}

/** 机组运行约束下的可用容量，供报价区间提示使用 */
export function billableRange(kind: FuelKind): { minMw: number; maxMw: number } {
  const t = UNIT_TECH[kind];
  return { minMw: t.minMw, maxMw: t.maxMw };
}
