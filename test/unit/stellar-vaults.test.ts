import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../src/config/load-policy.js";
import { fromStroops, toStroops } from "../../src/vaults/types.js";
import { impliedApyBps } from "../../src/vaults/stellar-source.js";
import { stellarExpertTxUrl } from "../../src/vaults/stellar-settlement.js";

describe("Stellar stroops conversion", () => {
  it("converts 7-decimal asset amounts to stroops and back", () => {
    expect(toStroops(1)).toBe(10_000_000n);
    expect(toStroops(123.4567891)).toBe(1_234_567_891n);
    expect(fromStroops(10_000_000n)).toBe(1);
    expect(fromStroops(500_000n)).toBe(0.05);
  });

  it("rejects negative or non-finite amounts", () => {
    expect(() => toStroops(-1)).toThrow();
    expect(() => toStroops(Number.NaN)).toThrow();
  });
});

describe("Stellar policy loading", () => {
  it("loads the default Stellar RWA policy cleanly", () => {
    const policy = loadPolicy();
    expect(policy.policy_version).toBe(1);
    expect(policy.vaults.length).toBeGreaterThanOrEqual(4);
    expect(policy.vaults.some((v) => v.vaultId === "benji-stellar")).toBe(true);
    expect(policy.max_allocation_per_vault).toBe(0.4);
    expect(policy.gross_cap).toBe(1.0);
  });
});

describe("Stellar Expert explorer links", () => {
  it("builds testnet and mainnet Stellar Expert URLs", () => {
    const hash = "a".repeat(64);
    expect(stellarExpertTxUrl(hash, "testnet")).toBe(
      `https://stellar.expert/explorer/testnet/tx/${hash}`,
    );
    expect(stellarExpertTxUrl(hash, "mainnet")).toBe(
      `https://stellar.expert/explorer/public/tx/${hash}`,
    );
  });
});

describe("impliedApyBps", () => {
  it("returns null with empty history or insufficient window", () => {
    const now = "2026-09-23T12:00:00.000Z";
    expect(impliedApyBps([], { at: now, totalDeposits: 1000 })).toBeNull();
    expect(
      impliedApyBps(
        [{ at: "2026-09-23T11:00:00.000Z", totalDeposits: 1000 }],
        { at: now, totalDeposits: 1001 },
      ),
    ).toBeNull();
  });

  it("computes annualized APY in bps across a sufficient window", () => {
    const start = { at: "2026-01-01T00:00:00.000Z", totalDeposits: 100_000 };
    // +1% over 73 days = 5% annualized = 500 bps
    const end = { at: "2026-03-15T00:00:00.000Z", totalDeposits: 101_000 };
    expect(impliedApyBps([start], end)).toBe(500);
  });
});
