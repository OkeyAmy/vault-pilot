import { describe, expect, it } from "vitest";
import {
  guardPassRate,
  heldIntervals,
  maxDrawdownBps,
  returnBpsOver,
  riskAdjustedScore,
  summarizeArm,
  yieldVolatilityBps,
} from "../../src/storage/leaderboard.js";
import type { SignedReceipt } from "../../src/storage/receipts.js";
import type { Allocation } from "../../src/vaults/types.js";

const HOUR_MS = 3_600_000;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

/** Only the fields the scoring reads carry meaning; the rest are ballast. */
function receipt(params: {
  epoch: number;
  atHour: number;
  post: Allocation;
  yields: Record<string, number>;
  passed?: boolean;
}): SignedReceipt {
  return {
    epoch: params.epoch,
    model: "arm",
    timestamp: new Date(T0 + params.atHour * HOUR_MS).toISOString(),
    settlement_mode: "accounting",
    pre_allocation: params.post,
    post_allocation: params.post,
    observed_yields_bps: params.yields,
    yield_source: "test",
    reasoning_model: "test-model",
    shadow_agent: false,
    response_id: "test",
    tx_hashes: [],
    reasoning_cost_usd: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    pre_weighted_yield_bps: 0,
    post_weighted_yield_bps: 0,
    yield_delta_bps: 0,
    policy_checks_passed: params.passed ?? true,
    policy_violations: [],
    rationale: "test",
    confidence: 1,
    risk_score: 0,
    receipt_hash: "0".repeat(64),
    anchor: null,
  };
}

// Two vaults, one paying 516bps and one paying nothing. Equal-weight baseline
// therefore sits at 258bps, so an arm fully in the payer is 258bps ahead.
const YIELDS = { maple: 516, cash: 0 };
const BASELINE: Allocation = { maple: 0.5, cash: 0.5 };
const ALL_IN: Allocation = { maple: 1 };

describe("heldIntervals", () => {
  it("scores a held epoch on the allocation's advantage, not on having moved", () => {
    const intervals = heldIntervals(
      [
        receipt({ epoch: 1, atHour: 0, post: ALL_IN, yields: YIELDS }),
        receipt({ epoch: 2, atHour: 1, post: ALL_IN, yields: YIELDS }),
      ],
      BASELINE,
      T0 + 2 * HOUR_MS,
    );

    // Epoch 2 changed nothing, and still earns its 258bps edge: the arm was
    // parked somewhere better than the baseline for the whole hour.
    expect(intervals.map((i) => i.spreadBps)).toEqual([258, 258]);
  });

  it("runs each interval from its own receipt to the next", () => {
    const intervals = heldIntervals(
      [
        receipt({ epoch: 1, atHour: 0, post: ALL_IN, yields: YIELDS }),
        receipt({ epoch: 2, atHour: 2, post: ALL_IN, yields: YIELDS }),
      ],
      BASELINE,
      T0 + 5 * HOUR_MS,
    );

    // 0h→2h, then 2h→now(5h): the open interval is still accruing.
    expect(intervals.map((i) => i.seconds)).toEqual([7200, 10800]);
  });

  it("gives an arm below the baseline a negative spread", () => {
    const [interval] = heldIntervals(
      [receipt({ epoch: 1, atHour: 0, post: { cash: 1 }, yields: YIELDS })],
      BASELINE,
      T0 + HOUR_MS,
    );

    // blindfold: math — all-cash yields 0bps, baseline yields 258bps, so 0 - 258.
    expect(interval!.spreadBps).toBe(-258);
  });

  it("refuses to invent negative holding time from an out-of-order timestamp", () => {
    const intervals = heldIntervals(
      [
        receipt({ epoch: 1, atHour: 3, post: ALL_IN, yields: YIELDS }),
        receipt({ epoch: 2, atHour: 1, post: ALL_IN, yields: YIELDS }),
      ],
      BASELINE,
      T0 + 4 * HOUR_MS,
    );

    expect(intervals[0]!.seconds).toBe(0);
    // blindfold: math — last receipt at 1h runs to now at 4h: 3h = 10800s.
    expect(intervals[1]!.seconds).toBe(10800);
  });
});

describe("returnBpsOver", () => {
  it("returns the full annual rate after exactly one year of holding", () => {
    // 10000bps is a 100% annual rate; held for a year, equity doubles, which
    // is a 10000bps return on the starting equity.
    const intervals = heldIntervals(
      [receipt({ epoch: 1, atHour: 0, post: { maple: 1 }, yields: { maple: 10_000 } })],
      BASELINE,
      T0 + 365 * 24 * HOUR_MS,
    );

    expect(returnBpsOver(intervals, (i) => i.allocation)).toBeCloseTo(10_000, 6);
  });

  it("scales the rate down to the fraction of a year actually held", () => {
    // A quarter of a year at 100% annual is a 25% return: 2500bps.
    const intervals = heldIntervals(
      [receipt({ epoch: 1, atHour: 0, post: { maple: 1 }, yields: { maple: 10_000 } })],
      BASELINE,
      T0 + 365 * 6 * HOUR_MS,
    );

    expect(returnBpsOver(intervals, (i) => i.allocation)).toBeCloseTo(2_500, 6);
  });

  it("earns nothing while no time has passed", () => {
    const intervals = heldIntervals(
      [receipt({ epoch: 1, atHour: 0, post: ALL_IN, yields: YIELDS })],
      BASELINE,
      T0,
    );

    expect(returnBpsOver(intervals, (i) => i.allocation)).toBe(0);
  });
});

describe("cross-arm comparability", () => {
  /** Time-weighted mean spread for a set of receipts. */
  function score(receipts: SignedReceipt[], now: number): number {
    const intervals = heldIntervals(receipts, BASELINE, now);
    const held = intervals.reduce((s, i) => s + i.seconds, 0);
    return intervals.reduce((s, i) => s + i.spreadBps * i.seconds, 0) / held;
  }

  it("scores two arms in the same allocation alike however many epochs they logged", () => {
    const now = T0 + 8 * HOUR_MS;

    // One arm decided once and was never heard from again — the shape of an
    // arm whose later epochs died to a network failure.
    const sparse = score([receipt({ epoch: 1, atHour: 0, post: ALL_IN, yields: YIELDS })], now);

    // The other logged an epoch every two hours, holding the same position.
    const dense = score(
      [0, 2, 4, 6].map((atHour, idx) =>
        receipt({ epoch: idx + 1, atHour, post: ALL_IN, yields: YIELDS }),
      ),
      now,
    );

    expect(sparse).toBe(258); // blindfold: math — 516bps held vs 258bps baseline for all 8h
    expect(dense).toBe(258); // blindfold: math — same constant spread, so epoch count cannot matter
  });

  it("weights a long hold above a brief one", () => {
    // 1h at +258, then 9h flat at the baseline: a tenth of the edge survives.
    const mostlyFlat = score(
      [
        receipt({ epoch: 1, atHour: 0, post: ALL_IN, yields: YIELDS }),
        receipt({ epoch: 2, atHour: 1, post: BASELINE, yields: YIELDS }),
      ],
      T0 + 10 * HOUR_MS,
    );

    expect(mostlyFlat).toBeCloseTo(25.8, 10);
  });
});

describe("risk metrics & risk-adjusted scoring", () => {
  it("reports zero maxDrawdownBps on empty, zero-duration, or monotonically growing curves", () => {
    expect(maxDrawdownBps([])).toBe(0);

    const zeroSec = heldIntervals(
      [receipt({ epoch: 1, atHour: 0, post: ALL_IN, yields: { maple: -5_000, cash: 0 } })],
      BASELINE,
      T0,
    );
    expect(maxDrawdownBps(zeroSec)).toBe(0);

    const rising = heldIntervals(
      [
        receipt({ epoch: 1, atHour: 0, post: ALL_IN, yields: YIELDS }),
        receipt({ epoch: 2, atHour: 24, post: ALL_IN, yields: YIELDS }),
      ],
      BASELINE,
      T0 + 48 * HOUR_MS,
    );
    expect(maxDrawdownBps(rising)).toBe(0);
  });

  it("measures peak-to-trough maxDrawdownBps across negative yield shocks and subsequent recovery", () => {
    const yearHours = 365 * 24;
    const intervals = heldIntervals(
      [
        // Year 1: +10% -> equity rises 1.00 -> 1.10 (peak)
        receipt({ epoch: 1, atHour: 0, post: ALL_IN, yields: { maple: 1_000, cash: 0 } }),
        // Year 2: -10% -> equity drops 1.10 -> 0.99 (1000bps drawdown off 1.10 peak)
        receipt({ epoch: 2, atHour: yearHours, post: ALL_IN, yields: { maple: -1_000, cash: 0 } }),
        // Year 3: +20% -> equity recovers past peak; max drawdown stays 1000bps
        receipt({ epoch: 3, atHour: 2 * yearHours, post: ALL_IN, yields: { maple: 2_000, cash: 0 } }),
      ],
      BASELINE,
      T0 + 3 * yearHours * HOUR_MS,
    );
    expect(maxDrawdownBps(intervals)).toBeCloseTo(1_000, 6);
  });

  it("computes yieldVolatilityBps and handles 0 or 1 sample without NaN", () => {
    expect(yieldVolatilityBps([])).toBe(0);
    expect(yieldVolatilityBps([516])).toBe(0);
    expect(yieldVolatilityBps([516, 516, 516])).toBe(0);
    expect(yieldVolatilityBps([400, 600])).toBe(100);
  });

  it("computes guardPassRate and penalizes riskAdjustedScore on drawdown, volatility, and failed guards", () => {
    expect(guardPassRate([])).toBe(0);
    const receipts = [
      receipt({ epoch: 1, atHour: 0, post: ALL_IN, yields: { maple: 400, cash: 0 }, passed: true }),
      receipt({ epoch: 2, atHour: 1, post: ALL_IN, yields: { maple: 600, cash: 0 }, passed: false }),
    ];
    expect(guardPassRate(receipts)).toBe(0.5);

    const row = summarizeArm("arm-a", receipts, BASELINE, T0 + 2 * HOUR_MS);
    expect(row).not.toBeNull();
    expect(row!.guardPassRate).toBe(0.5);
    expect(row!.yieldVolatilityBps).toBe(100);
    expect(row!.maxDrawdownBps).toBe(0);
    // Mean spread = ((400-200) + (600-300)) / 2 = 250bps; penalized = 250 - 0 - 25 = 225; * 0.5 = 112.5
    expect(row!.riskAdjustedScore).toBeCloseTo(112.5, 6);

    // Negative edge must never improve when guardPassRate drops below 1.0
    const losingCompliant = riskAdjustedScore({
      spreadBps: -200,
      maxDrawdownBps: 0,
      yieldVolatilityBps: 0,
      guardPassRate: 1,
    });
    const losingViolator = riskAdjustedScore({
      spreadBps: -200,
      maxDrawdownBps: 0,
      yieldVolatilityBps: 0,
      guardPassRate: 0.5,
    });
    expect(losingViolator).toBeLessThan(losingCompliant);
    expect(summarizeArm("empty", [], BASELINE, T0)).toBeNull();
  });
});
