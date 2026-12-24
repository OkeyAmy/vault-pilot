import { writeFileSync } from "node:fs";
import { loadModelConfigs } from "../reasoning/model-configs.js";
import { loadPolicy } from "../config/load-policy.js";
import { listReceipts, type SignedReceipt } from "./receipts.js";
import {
  accrueEquity,
  allocationsEqual,
  equityUsd,
  staticBaselineAllocation,
  weightedYieldBps,
} from "./portfolio.js";
import type { Allocation } from "../vaults/types.js";

const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;

export interface LeaderboardRow {
  model_id: string;
  reasoning_model: string;
  shadow_agent: boolean;
  epochs: number;
  rebalances: number;
  /**
   * The ranking key: the annualized yield advantage this arm held over the
   * equal-weight baseline, averaged across every epoch by how long the
   * allocation was actually held. Nonzero whenever the arm is sitting
   * somewhere better than the baseline, whether or not it moved this epoch.
   */
  time_weighted_spread_bps: number;
  /** Realized return since the first receipt, in bps of starting equity. */
  realized_return_bps: number;
  /**
   * What the equal-weight baseline returned over *this arm's* intervals,
   * priced on this arm's snapshots. Comparable to realized_return_bps beside
   * it; not comparable across arms, because arms with different epoch
   * cadences sample the drifting yields at different moments. Cross-arm
   * comparison is what time_weighted_spread_bps is for.
   */
  baseline_return_bps: number;
  /** realized minus baseline: money actually earned by deciding well. */
  excess_return_bps: number;
  /** Peak-to-trough compounded equity drawdown, in bps (>= 0). */
  maxDrawdownBps: number;
  /** Population std-dev of observed portfolio annualized yield, in bps (>= 0). */
  yieldVolatilityBps: number;
  /** Fraction of epochs that passed the deterministic policy guard chain (0..1). */
  guardPassRate: number;
  /** Downside-, volatility-, and compliance-adjusted annualized spread score, in bps. */
  riskAdjustedScore: number;
  /** Hours of holding time the numbers above are measured over. */
  hold_hours: number;
  /**
   * Sum of per-epoch yield improvements, in bps. Retained because it is a
   * direct receipt fact and verify.py checks it — but it scores rebalancing
   * events, not performance, so it is no longer the ranking key: an arm that
   * holds a winning allocation scores exactly zero on it every epoch.
   */
  cumulative_yield_delta_bps: number;
  /** Weighted yield of the latest recorded allocation, in bps. */
  current_yield_bps: number;
  total_reasoning_cost_usd: number;
  cost_per_decision_usd: number;
  guard_failures: number;
  policy_compliance_pct: number;
  mean_confidence: number;
  mean_risk_score: number;
  /** Where this arm currently sits — the point of comparing arms at all. */
  current_allocation: Record<string, number>;
  /** Most recent reasoning, so the table can show why, not only how much. */
  latest_rationale: string;
  latest_epoch: number;
  /** Last ≤12 per-epoch yield deltas, oldest first. */
  recent_yield_deltas_bps: number[];
  /** Last ≤12 per-epoch spreads over baseline, oldest first — the tape. */
  recent_spread_bps: number[];
  receipts_anchored: number;
  last_epoch_at: string;
}

export interface HeldInterval {
  /** Annualized advantage over the baseline while this allocation was held. */
  spreadBps: number;
  armYieldBps: number;
  baselineYieldBps: number;
  yields: Record<string, number>;
  allocation: Allocation;
  seconds: number;
}

/**
 * An allocation earns for as long as it is held, not only on the epoch it is
 * chosen. Each receipt therefore covers the stretch from its own timestamp to
 * the next one — and the final receipt covers the stretch still running, so a
 * parked arm's score keeps moving between epochs.
 *
 * Both the arm and the baseline are priced on the snapshot recorded in that
 * same receipt. Yields drift between epochs, and comparing an arm to a
 * baseline drawn from a different moment would hand free ground to whichever
 * arm happened to be benchmarked against a worse one.
 */
export function heldIntervals(receipts: SignedReceipt[], baseline: Allocation, now: number): HeldInterval[] {
  return receipts.map((r, i) => {
    const startedAt = Date.parse(r.timestamp);
    const endedAt = i + 1 < receipts.length ? Date.parse(receipts[i + 1]!.timestamp) : now;
    const armYieldBps = weightedYieldBps(r.post_allocation, r.observed_yields_bps);
    const baselineYieldBps = weightedYieldBps(baseline, r.observed_yields_bps);
    return {
      spreadBps: armYieldBps - baselineYieldBps,
      armYieldBps,
      baselineYieldBps,
      yields: r.observed_yields_bps,
      allocation: r.post_allocation,
      // Clock skew or a hand-edited timestamp must not produce negative time.
      seconds: Math.max(0, (endedAt - startedAt) / 1000),
    };
  });
}

/** Compound an equity curve across held intervals at simple annualized rates. */
export function returnBpsOver(
  intervals: HeldInterval[],
  allocationFor: (interval: HeldInterval) => Allocation,
): number {
  const start = equityUsd();
  const end = intervals.reduce((equity, interval) => {
    if (interval.seconds === 0) return equity;
    return accrueEquity({
      equityUsd: equity,
      allocation: allocationFor(interval),
      vaultYieldsBps: interval.yields,
      epochsPerYear: SECONDS_PER_YEAR / interval.seconds,
    });
  }, start);
  return (end / start - 1) * 10_000;
}

/** Peak-to-trough compounded equity drawdown across held intervals, in bps. */
export function maxDrawdownBps(
  intervals: HeldInterval[],
  allocationFor: (interval: HeldInterval) => Allocation = (i) => i.allocation,
): number {
  let equity = equityUsd();
  let peak = equity;
  let maxDd = 0;
  for (const interval of intervals) {
    if (interval.seconds <= 0) continue;
    equity = accrueEquity({
      equityUsd: equity,
      allocation: allocationFor(interval),
      vaultYieldsBps: interval.yields,
      epochsPerYear: SECONDS_PER_YEAR / interval.seconds,
    });
    if (equity > peak) {
      peak = equity;
    } else if (peak > 0) {
      maxDd = Math.max(maxDd, ((peak - equity) / peak) * 10_000);
    }
  }
  return maxDd;
}

/** Population std-dev of observed portfolio annualized yields, in bps. */
export function yieldVolatilityBps(yieldsBps: number[]): number {
  if (yieldsBps.length <= 1) return 0;
  const mean = yieldsBps.reduce((s, y) => s + y, 0) / yieldsBps.length;
  const variance = yieldsBps.reduce((s, y) => s + (y - mean) ** 2, 0) / yieldsBps.length;
  return Math.sqrt(variance);
}

/** Fraction of receipts passing deterministic policy guard checks (0..1). */
export function guardPassRate(
  receipts: Pick<SignedReceipt, "policy_checks_passed">[],
): number {
  if (receipts.length === 0) return 0;
  const passed = receipts.filter((r) => r.policy_checks_passed).length;
  return passed / receipts.length;
}

/** Downside-, volatility-, and guard-compliance-adjusted spread score, in bps. */
export function riskAdjustedScore(params: {
  spreadBps: number;
  maxDrawdownBps: number;
  yieldVolatilityBps: number;
  guardPassRate: number;
}): number {
  const passRate = Math.min(1, Math.max(0, params.guardPassRate));
  const dd = Math.max(0, params.maxDrawdownBps);
  const vol = Math.max(0, params.yieldVolatilityBps);
  const penalized = params.spreadBps - 0.5 * dd - 0.25 * vol;
  return penalized >= 0 ? penalized * passRate : penalized * (2 - passRate);
}

export function summarizeArm(
  modelId: string,
  receipts: SignedReceipt[],
  baseline: Allocation,
  now: number,
): LeaderboardRow | null {
  if (receipts.length === 0) return null;
  const last = receipts[receipts.length - 1]!;
  const guardFailures = receipts.filter((r) => !r.policy_checks_passed).length;
  const totalCost = receipts.reduce((s, r) => s + r.reasoning_cost_usd, 0);
  const rebalances = receipts.filter(
    (r) => !allocationsEqual(r.pre_allocation, r.post_allocation),
  ).length;

  const intervals = heldIntervals(receipts, baseline, now);
  const heldSeconds = intervals.reduce((s, i) => s + i.seconds, 0);
  // Normalizing by held time is what lets an arm with three receipts be
  // compared to one with seven. Epoch count is a function of how many runs
  // survived the network, which is not a quality the tournament is judging.
  // Before any time has passed the plain mean is the only honest answer.
  const timeWeightedSpreadBps =
    heldSeconds > 0
      ? intervals.reduce((s, i) => s + i.spreadBps * i.seconds, 0) / heldSeconds
      : intervals.reduce((s, i) => s + i.spreadBps, 0) / intervals.length;

  const realizedReturnBps = returnBpsOver(intervals, (i) => i.allocation);
  const baselineReturnBps = returnBpsOver(intervals, () => baseline);
  const ddBps = maxDrawdownBps(intervals, (i) => i.allocation);
  const volBps = yieldVolatilityBps(intervals.map((i) => i.armYieldBps));
  const passRate = guardPassRate(receipts);
  const adjScore = riskAdjustedScore({
    spreadBps: timeWeightedSpreadBps,
    maxDrawdownBps: ddBps,
    yieldVolatilityBps: volBps,
    guardPassRate: passRate,
  });

  return {
    time_weighted_spread_bps: timeWeightedSpreadBps,
    realized_return_bps: realizedReturnBps,
    baseline_return_bps: baselineReturnBps,
    excess_return_bps: realizedReturnBps - baselineReturnBps,
    maxDrawdownBps: ddBps,
    yieldVolatilityBps: volBps,
    guardPassRate: passRate,
    riskAdjustedScore: adjScore,
    hold_hours: heldSeconds / 3600,
    model_id: modelId,
    reasoning_model: last.reasoning_model,
    shadow_agent: last.shadow_agent,
    epochs: receipts.length,
    rebalances,
    cumulative_yield_delta_bps: receipts.reduce((s, r) => s + r.yield_delta_bps, 0),
    current_yield_bps: last.post_weighted_yield_bps,
    total_reasoning_cost_usd: totalCost,
    cost_per_decision_usd: totalCost / receipts.length,
    guard_failures: guardFailures,
    policy_compliance_pct: ((receipts.length - guardFailures) / receipts.length) * 100,
    mean_confidence: receipts.reduce((s, r) => s + r.confidence, 0) / receipts.length,
    mean_risk_score: receipts.reduce((s, r) => s + r.risk_score, 0) / receipts.length,
    current_allocation: last.post_allocation,
    latest_rationale: last.rationale,
    latest_epoch: last.epoch,
    recent_yield_deltas_bps: receipts.slice(-12).map((r) => r.yield_delta_bps),
    recent_spread_bps: intervals.slice(-12).map((i) => i.spreadBps),
    receipts_anchored: receipts.filter((r) => r.anchor).length,
    last_epoch_at: last.timestamp,
  };
}

export function buildLeaderboard(now = Date.now()): LeaderboardRow[] {
  // Every arm is measured against the same equal-weight baseline, and every
  // arm's open interval ends at the same instant, so no arm is scored on a
  // clock of its own.
  const baseline = staticBaselineAllocation(loadPolicy().vaults.map((v) => v.vaultId));
  return loadModelConfigs()
    .map((m) => summarizeArm(m.id, listReceipts(m.id), baseline, now))
    .filter((row): row is LeaderboardRow => row !== null)
    .sort((a, b) => b.riskAdjustedScore - a.riskAdjustedScore);
}

export function writeLeaderboardJson(path = "leaderboard.json"): LeaderboardRow[] {
  const rows = buildLeaderboard();
  writeFileSync(path, JSON.stringify({ generated_at: new Date().toISOString(), rows }, null, 2));
  return rows;
}
