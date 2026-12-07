import { NETWORK } from '../config/params.js';

export interface NetworkLine {
  id: string;
  from: number;
  to: number;
  xPu: number;
  limitMw: number;
}

export interface PtdfMatrix {
  nodes: number[];
  refNode: number;
  /** 线路 → (节点 → PTDF)。参考节点列恒为 0（注入由参考节点平衡）。 */
  byLine: Map<string, Map<number, number>>;
  lines: NetworkLine[];
}

/**
 * 无损直流模型的 PTDF（功率转移分布因子）。
 * PTDF_{l,k} = (X_{i,k} − X_{j,k}) / x_l，其中 X 为降阶 B 逆矩阵（参考节点行列置 0）。
 *
 * 只用于 3 节点，但实现是通用的：B = A·diag(1/x)·Aᵀ 的节点电纳矩阵。
 */
export function buildPtdf(
  nodes: readonly number[],
  refNode: number,
  lines: readonly NetworkLine[],
): PtdfMatrix {
  const idx = new Map<number, number>();
  nodes.forEach((n, i) => idx.set(n, i));
  const n = nodes.length;

  const B = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (const l of lines) {
    const i = idx.get(l.from)!;
    const j = idx.get(l.to)!;
    const b = 1 / l.xPu;
    B[i]![i]! += b;
    B[j]![j]! += b;
    B[i]![j]! -= b;
    B[j]![i]! -= b;
  }

  // 去掉参考节点后求逆
  const keep = nodes.map((_, i) => i).filter((i) => nodes[i] !== refNode);
  const m = keep.length;
  const reduced = keep.map((r) => keep.map((c) => B[r]![c]!));
  const inv = invert(reduced);

  const X = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  keep.forEach((r, a) => {
    keep.forEach((c, b2) => {
      X[r]![c]! = inv[a]![b2]!;
    });
  });

  const byLine = new Map<string, Map<number, number>>();
  for (const l of lines) {
    const i = idx.get(l.from)!;
    const j = idx.get(l.to)!;
    const col = new Map<number, number>();
    for (const k of nodes) {
      col.set(k, (X[i]![idx.get(k)!]! - X[j]![idx.get(k)!]!) / l.xPu);
    }
    byLine.set(l.id, col);
  }
  return { nodes: [...nodes], refNode, byLine, lines: [...lines] };
}

/** 给定各节点净注入（MW，发电为正、负荷为负），返回各线路潮流（MW）。 */
export function dcFlows(
  ptdf: PtdfMatrix,
  injections: ReadonlyMap<number, number>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of ptdf.lines) {
    const col = ptdf.byLine.get(l.id)!;
    let flow = 0;
    for (const [node, p] of injections) {
      if (node === ptdf.refNode) continue; // 参考节点的注入由平衡机承担，PTDF 列为 0
      flow += (col.get(node) ?? 0) * p;
    }
    out.set(l.id, flow);
  }
  return out;
}

export const DEFAULT_PTDF: PtdfMatrix = buildPtdf(
  NETWORK.nodes,
  NETWORK.refNode,
  NETWORK.lines as unknown as NetworkLine[],
);

/** 高斯-约当求逆（小规模，纯教学/仿真用途） */
function invert(a: number[][]): number[][] {
  const n = a.length;
  const m = a.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[pivot]![col]!)) pivot = r;
    if (Math.abs(m[pivot]![col]!) < 1e-15) throw new Error('singular matrix');
    [m[col], m[pivot]] = [m[pivot]!, m[col]!];
    const p = m[col]![col]!;
    for (let c = 0; c < 2 * n; c++) m[col]![c]! /= p;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r]![col]!;
      if (f === 0) continue;
      for (let c = 0; c < 2 * n; c++) m[r]![c]! -= f * m[col]![c]!;
    }
  }
  return m.map((row) => row.slice(n));
}
