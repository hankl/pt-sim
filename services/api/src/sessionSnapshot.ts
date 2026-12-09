import type {
  BenchmarkPrices,
  ResourceBill,
  SettlementPools,
  SpotIntervalResult,
} from '@pt/engine';
import type { Game, Phase, Role } from './game.js';

export interface SessionHumanSnapshot {
  name: string;
  teamId: string;
  role: Role;
  resources: string[];
}

export interface SessionBaseSnapshot {
  cleared: boolean;
  volume: number;
  priceC: number | null;
  buyMarginalX10: number | null;
  sellMarginalX10: number | null;
  unmatched: { buy: number; sell: number } | null;
  fills: Array<{ resourceId: string; teamId: string; kind: string; qty: number; priceC: number }>;
}

export interface SessionSpotSnapshot {
  cleared: boolean;
  daUniformC: [number, number] | null;
  rtUniformC: [number, number] | null;
  congestedIntervals: number;
  startups: Array<{ id: string; count: number }>;
  checks: unknown;
  balanced: boolean;
  pools: SettlementPools;
  benchmarks: BenchmarkPrices;
  ranking: {
    gens: Array<{ teamId: string; owner: string | null; profitCents: bigint; rank: number }>;
    loads: Array<{ teamId: string; owner: string | null; avgPriceYuan: number; rank: number }>;
  };
  bills: Array<Omit<ResourceBill, 'intervalItems'>>;
  intervals: Array<{
    index: number;
    loadMw: number;
    uniformPriceC: number;
    nodePriceC: Record<string, number>;
    congested: boolean;
  }>;
}

export interface SessionSnapshot {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  phase: Phase;
  teams: number;
  humans: SessionHumanSnapshot[];
  base: SessionBaseSnapshot | null;
  spot: SessionSpotSnapshot | null;
}

const range = (xs: number[]): [number, number] | null =>
  xs.length ? [Math.min(...xs), Math.max(...xs)] : null;

const kindOf = (resourceId: string): string =>
  resourceId.startsWith('煤机') ? 'COAL' : resourceId.startsWith('燃机') ? 'GAS' : 'LOAD';

/** 把当前内存场次转成可落库、可回放的历史快照 */
export function buildSessionSnapshot(game: Game, updatedAt = Date.now()): SessionSnapshot {
  const base = game.baseResult;
  const day = game.day;
  const teamByResource = new Map<string, string>();
  for (const team of game.teams) for (const id of team.resources) teamByResource.set(id, team.teamId);

  const baseSnapshot: SessionBaseSnapshot | null = base
    ? {
        cleared: true,
        volume: base.volume,
        priceC: base.priceC,
        buyMarginalX10: base.buyMarginalX10,
        sellMarginalX10: base.sellMarginalX10,
        unmatched: base.unmatched,
        fills: base.fills.map((f) => ({
          resourceId: f.resourceId,
          teamId: teamByResource.get(f.resourceId) ?? '',
          kind: kindOf(f.resourceId),
          qty: f.qty,
          priceC: f.priceC,
        })),
      }
    : null;

  const intervalView = (iv: SpotIntervalResult) => ({
    index: iv.index,
    loadMw: iv.loadMw,
    uniformPriceC: iv.uniformPriceC,
    nodePriceC: Object.fromEntries(
      Object.entries(iv.nodePriceC).map(([node, price]) => [node, price]),
    ) as Record<string, number>,
    congested: iv.congested,
  });

  const spotSnapshot: SessionSpotSnapshot | null = day
    ? {
        cleared: true,
        daUniformC: range(day.da.intervals.map((iv) => iv.uniformPriceC)),
        rtUniformC: range(day.rt.intervals.map((iv) => iv.uniformPriceC)),
        congestedIntervals: day.rt.intervals.filter((iv) => iv.congested).length,
        startups: Object.entries(day.da.startups)
          .filter(([, n]) => n > 0)
          .map(([id, count]) => ({ id, count })),
        checks: day.rt.checks,
        balanced: day.settlement.checks.balanced,
        pools: day.settlement.pools,
        benchmarks: day.settlement.benchmarks,
        ranking: {
          gens: day.ranking.gens.map((x) => ({
            teamId: x.teamId,
            owner: x.owner ?? null,
            profitCents: x.profitCents,
            rank: x.rank,
          })),
          loads: day.ranking.loads.map((x) => ({
            teamId: x.teamId,
            owner: x.owner ?? null,
            avgPriceYuan: x.avgPriceYuan,
            rank: x.rank,
          })),
        },
        // 逐点账单体积太大，历史回放保留科目汇总即可
        bills: day.settlement.bills.map(({ intervalItems: _intervalItems, ...bill }) => bill),
        intervals: day.rt.intervals.map(intervalView),
      }
    : null;

  return {
    id: game.id,
    name: game.name,
    createdAt: game.createdAt,
    updatedAt,
    phase: game.phase,
    teams: game.teams.length,
    humans: game.humans.map((h) => ({
      name: h.name,
      teamId: h.teamId,
      role: h.role,
      resources: [...h.resources],
    })),
    base: baseSnapshot,
    spot: spotSnapshot,
  };
}