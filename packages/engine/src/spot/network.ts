import { DEFAULT_PTDF, dcFlows } from '../network/ptdf.js';
import { NETWORK } from '../config/params.js';

export interface LineBound {
  lineId: string;
  /** 该线路对「煤机（节点2）总出力」给出的上下限 */
  loMw: number;
  hiMw: number;
}

export interface CoalBounds {
  loMw: number;
  hiMw: number;
  byLine: LineBound[];
}

const COAL_NODE = 2;
const LOAD_NODE = 3;
const EPS = 1e-6;

/**
 * 把 3 节点直流网络的线路限额，降维成「煤机（节点 2）总出力」的可行区间。
 *
 * 本赛制下：燃气在节点 1（参考节点）、燃煤在节点 2、负荷全部在节点 3，
 * 潮流只取决于两个注入（P2 与 −D），因此每条线路给出一个 P2 的线性上下限。
 *
 *   flow_l = PTDF[l][2] · P2 − PTDF[l][3] · D
 *   |flow_l| ≤ limit_l   ⇒   P2 ∈ [lo_l, hi_l]
 *
 * 这一步把 LP 降成了 1 维凸问题，可以精确求解并给出节点电价。
 */
export function coalInjectionBounds(loadMw: number): CoalBounds {
  const byLine: LineBound[] = [];
  for (const line of NETWORK.lines) {
    const a = DEFAULT_PTDF.byLine.get(line.id)!.get(COAL_NODE)!;
    const b = DEFAULT_PTDF.byLine.get(line.id)!.get(LOAD_NODE)!;
    // flow = a·P2 − b·D ; −L ≤ flow ≤ L
    const shift = b * loadMw;
    const lo = (shift - line.limitMw) / a;
    const hi = (shift + line.limitMw) / a;
    byLine.push({ lineId: line.id, loMw: Math.min(lo, hi), hiMw: Math.max(lo, hi) });
  }
  return {
    loMw: Math.max(...byLine.map((b) => b.loMw)),
    hiMw: Math.min(...byLine.map((b) => b.hiMw)),
    byLine,
  };
}

export interface PriceResolution {
  nodePriceC: Record<number, number>;
  uniformPriceC: number;
  congested: boolean;
  binding?: { lineId: string; shadowYuan: number };
}

/**
 * 由「煤机边际价 MCc、燃气边际价 λ（= 参考节点价）、煤机总出力 P2」反推节点电价。
 *
 * 直流模型下 LMP_k = λ − Σ_l μ_l · PTDF_{l,k}。单条线路阻塞时，
 * 由节点 2 上边际机组的 KKT 条件 μ = (λ − MCc)/PTDF_{l,2}，代回即可得节点 3 的价格。
 *   L23 阻塞：PTDF_{·,2}=+0.375、PTDF_{·,3}=−0.375 → LMP_3 = 2λ − MCc
 */
export function resolvePrices(
  loadMw: number,
  coalMw: number,
  gasMw: number,
  coalMarginalX10: number,
  gasMarginalX10: number,
  nonCongestedPriceX10: number,
  coalInterior: boolean,
): PriceResolution {
  const lambda = gasMarginalX10;
  const mcc = coalMarginalX10;

  const flows = dcFlows(DEFAULT_PTDF, new Map([[1, gasMw], [2, coalMw], [3, -loadMw]]));
  const limitOf = new Map<string, number>(NETWORK.lines.map((l) => [l.id as string, l.limitMw]));

  // 找出顶到限额的线路；coalInterior 为 false 时说明煤机自身顶在容量边界，不做阻塞定价
  let bindingLine: string | null = null;
  if (coalInterior) {
    for (const [lineId, flow] of flows) {
      const limit = limitOf.get(lineId)!;
      if (Math.abs(Math.abs(flow) - limit) < 1e-6) {
        bindingLine = lineId;
        break;
      }
    }
  }

  if (!bindingLine) {
    const p = Math.round(nonCongestedPriceX10 * 10);
    return { nodePriceC: { 1: p, 2: p, 3: p }, uniformPriceC: p, congested: false };
  }

  const a = DEFAULT_PTDF.byLine.get(bindingLine)!.get(COAL_NODE)!;
  const p3 = DEFAULT_PTDF.byLine.get(bindingLine)!.get(LOAD_NODE)!;
  const mu = (lambda - mcc) / a; // 单位：元/MWh
  const lmp3 = lambda - mu * p3;
  const lmp1 = lambda;
  const lmp2 = lambda - mu * a;

  const nodePriceC = {
    1: Math.round(lmp1 * 10),
    2: Math.round(lmp2 * 10),
    3: Math.round(lmp3 * 10),
  };
  // 统一电价 = 按各机组出清电量对节点电价加权
  const weighted = (lmp1 * gasMw + lmp2 * coalMw) / Math.max(1, loadMw);
  return {
    nodePriceC,
    uniformPriceC: Math.round(weighted * 10),
    congested: true,
    binding: { lineId: bindingLine, shadowYuan: mu },
  };
}

export function assertTopology(): void {
  // 当前降维推导假定：发电仅在节点 1、2，负荷仅在节点 3
  for (const l of NETWORK.lines) {
    if (![1, 2, 3].includes(l.from) || ![1, 2, 3].includes(l.to)) {
      throw new Error('网络拓扑超出降维假设');
    }
  }
  void EPS;
}
