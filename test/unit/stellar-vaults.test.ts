import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StrKey, TransactionBuilder, nativeToScVal, rpc as SorobanRpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../src/config/load-policy.js";
import { fromStroops, toStroops, type VaultDef } from "../../src/vaults/types.js";
import {
  StellarSourceError,
  fetchStellarYields,
  impliedApyBps,
  networkPassphrase,
  readSorobanVaultState,
  type SorobanRpcClient,
} from "../../src/vaults/stellar-source.js";
import { stellarExpertTxUrl } from "../../src/vaults/stellar-settlement.js";
import { YieldSourceError, fetchCurrentYields } from "../../src/vaults/yield-source.js";

const VALID_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 0x2a));
const BAD_CHECKSUM_CONTRACT_ID =
  VALID_CONTRACT_ID.slice(0, -2) + (VALID_CONTRACT_ID.endsWith("AA") ? "BB" : "AA");

function makeMockRpc(opts: {
  totalDepositsStroops?: bigint;
  receiptCount?: bigint;
  paused?: boolean;
  failMethod?: string;
}): SorobanRpcClient {
  return {
    simulateTransaction: async (tx) => {
      const env = xdr.TransactionEnvelope.fromXDR(tx.toXDR(), "base64");
      const hostFn = env.v1().tx().operations()[0]!.body().invokeHostFunctionOp().hostFunction();
      const fnName = hostFn.invokeContract().functionName().toString("utf-8");

      if (opts.failMethod === fnName) {
        return {
          id: "sim-err",
          latestLedger: 100,
          error: `HostError: trap in ${fnName}`,
          _parsed: true,
        } as unknown as SorobanRpc.Api.SimulateTransactionErrorResponse;
      }

      let retval: xdr.ScVal;
      if (fnName === "total_deposits") {
        retval = nativeToScVal(opts.totalDepositsStroops ?? 250_000_000_000n, { type: "i128" });
      } else if (fnName === "receipt_count") {
        retval = nativeToScVal(opts.receiptCount ?? 14n, { type: "u64" });
      } else if (fnName === "get_config") {
        retval = nativeToScVal({ paused: Boolean(opts.paused) });
      } else {
        throw new Error(`Unexpected method ${fnName}`);
      }

      return {
        id: "sim-ok",
        latestLedger: 100,
        events: [],
        result: { auth: [], retval },
        _parsed: true,
      } as unknown as SorobanRpc.Api.SimulateTransactionSuccessResponse;
    },
  };
}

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

  it("validates Soroban contractId with StrKey.isValidContract when source is soroban", () => {
    const dir = mkdtempSync(join(tmpdir(), "vp-policy-"));
    try {
      const validYaml = join(dir, "valid.yaml");
      writeFileSync(
        validYaml,
        [
          "policy_version: 1",
          "max_allocation_per_vault: 0.6",
          "min_rebalance_spread_bps: 10",
          "gross_cap: 1.0",
          "vaults:",
          '  - vaultId: "soroban-usdc"',
          '    label: "Soroban Treasury Vault"',
          '    assetClass: "savings"',
          '    source: "soroban"',
          `    contractId: "${VALID_CONTRACT_ID}"`,
          '  - vaultId: "benji-stellar"',
          '    label: "BENJI"',
          '    assetClass: "tokenized-treasury"',
          '    source: "index"',
          '    poolId: "pool-1"',
        ].join("\n"),
      );
      const parsed = loadPolicy(validYaml);
      expect(parsed.vaults[0]?.contractId).toBe(VALID_CONTRACT_ID);

      const badChecksumYaml = join(dir, "bad-checksum.yaml");
      writeFileSync(
        badChecksumYaml,
        [
          "policy_version: 1",
          "max_allocation_per_vault: 0.6",
          "min_rebalance_spread_bps: 10",
          "gross_cap: 1.0",
          "vaults:",
          '  - vaultId: "soroban-bad"',
          '    label: "Bad Checksum Vault"',
          '    assetClass: "savings"',
          '    source: "soroban"',
          `    contractId: "${BAD_CHECKSUM_CONTRACT_ID}"`,
          '  - vaultId: "benji-stellar"',
          '    label: "BENJI"',
          '    assetClass: "tokenized-treasury"',
          '    source: "index"',
          '    poolId: "pool-1"',
        ].join("\n"),
      );
      expect(() => loadPolicy(badChecksumYaml)).toThrow(/contractId must be a valid Soroban/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
    const end = { at: "2026-03-15T00:00:00.000Z", totalDeposits: 101_000 };
    expect(impliedApyBps([start], end)).toBe(500);
  });
});

describe("Soroban RPC yield source adapter", () => {
  const sorobanVault: VaultDef = {
    vaultId: "treasury-soroban",
    label: "Soroban USDC Vault",
    assetClass: "savings",
    source: "soroban",
    contractId: VALID_CONTRACT_ID,
  };

  it("reads live Soroban vault state via simulateTransaction and converts stroops", async () => {
    const state = await readSorobanVaultState(sorobanVault, {
      network: "testnet",
      rpcServer: makeMockRpc({ totalDepositsStroops: 125_500_000_000n, receiptCount: 7n }),
      now: new Date("2026-10-01T00:00:00.000Z"),
    });
    expect(state).toEqual({
      vaultId: "treasury-soroban",
      contractId: VALID_CONTRACT_ID,
      totalDeposits: 12_550,
      receiptCount: 7,
      paused: false,
      observedAt: "2026-10-01T00:00:00.000Z",
    });
  });

  it("rejects missing or invalid contractId and reports simulation errors clearly", async () => {
    await expect(
      readSorobanVaultState({ ...sorobanVault, contractId: BAD_CHECKSUM_CONTRACT_ID }),
    ).rejects.toThrow(StellarSourceError);

    await expect(
      readSorobanVaultState(sorobanVault, {
        network: "testnet",
        rpcServer: makeMockRpc({ failMethod: "total_deposits" }),
      }),
    ).rejects.toThrow(/Soroban simulation failed for vault "treasury-soroban"/);
  });
});

describe("fetchCurrentYields with Soroban and index vaults", () => {
  const sorobanVault: VaultDef = {
    vaultId: "soroban-usdc",
    label: "Soroban USDC",
    assetClass: "savings",
    source: "soroban",
    contractId: VALID_CONTRACT_ID,
  };
  const indexVault: VaultDef = {
    vaultId: "benji-index",
    label: "BENJI",
    assetClass: "tokenized-treasury",
    source: "index",
    poolId: "pool-benji",
  };

  it("merges Soroban and index yields in policy order and derives APY across observations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vp-history-"));
    const historyPath = join(dir, "history.json");
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              pool: "pool-benji",
              apy: 4.85,
              apyBase: 4.85,
              tvlUsd: 500_000,
              project: "franklin",
              symbol: "BENJI",
              chain: "Stellar",
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    try {
      await fetchStellarYields([sorobanVault], {
        historyPath,
        network: "testnet",
        rpcServer: makeMockRpc({ totalDepositsStroops: 1_000_000_000_000n }),
        now: new Date("2026-01-01T00:00:00.000Z"),
      });

      const merged = await fetchCurrentYields([indexVault, sorobanVault], {
        historyPath,
        network: "testnet",
        rpcServer: makeMockRpc({ totalDepositsStroops: 1_010_000_000_000n }),
        now: new Date("2026-03-15T00:00:00.000Z"),
        fetchImpl: mockFetch,
      });

      expect(merged.map((y) => y.vaultId)).toEqual(["benji-index", "soroban-usdc"]);
      expect(merged[0]?.apyBps).toBe(485);
      expect(merged[1]?.apyKnown).toBe(true);
      expect(merged[1]?.apyBps).toBe(500);
      expect(merged[1]?.tvlUsd).toBe(101_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wraps Soroban adapter failures in YieldSourceError with clear diagnostics", async () => {
    await expect(
      fetchCurrentYields([sorobanVault], {
        network: "testnet",
        rpcServer: makeMockRpc({ failMethod: "get_config" }),
      }),
    ).rejects.toThrow(YieldSourceError);
  });
});
