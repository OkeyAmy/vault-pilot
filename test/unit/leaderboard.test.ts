import { describe, expect, it } from "vitest";
import { heldIntervals, returnBpsOver } from "../../src/storage/leaderboard.js";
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
    policy_checks_passed: true,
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
