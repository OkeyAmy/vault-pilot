export type VaultSource = "soroban" | "index";

export type StellarNetwork = "testnet" | "mainnet";

export interface VaultDef {
  /** Stable internal id used in allocations, prompts and receipts. */
  vaultId: string;
  label: string;
  assetClass: "tokenized-treasury" | "private-credit" | "savings" | "structured-credit";
  /**
   * `soroban` — a Soroban RWA treasury vault read directly via Soroban RPC (`contractId`).
   * `index`   — a tokenized-RWA vault whose yield is read from a public index (`poolId`).
   */
  source: VaultSource;
  /** Stellar asset code (e.g. BENJI, USDY, USDC, XLM). */
  assetCode?: string;
  /** Stellar asset issuer (G... address or "native"). */
  assetIssuer?: string;
  /** Soroban contract ID (C... address), for `source: "soroban"`. */
  contractId?: string;
  /** Index pool identifier, for `source: "index"`. */
  poolId?: string;
}

export interface VaultYield {
  vaultId: string;
  poolId: string;
  apyBps: number;
  /**
   * False when yield could not yet be derived (an onchain Soroban vault needs two
   * observations across the minimum window). Callers must not treat apyBps as meaningful.
   */
  apyKnown?: boolean;
  tvlUsd: number;
  /** Vault total deposits in 7-decimal asset units, when read from Soroban. */
  totalDeposits?: number;
  /** Timestamp reported by the upstream source for this datapoint. */
  observedAt: string;
}

/** Fraction of total equity allocated to each vaultId, e.g. { "benji": 0.4 }. */
export type Allocation = Record<string, number>;

export interface AllocationChange {
  vaultId: string;
  side: "increase" | "decrease";
  amountUsd: number;
}

/** Stellar assets use 7 decimal places (1 unit = 10,000,000 stroops). */
export const STROOPS_PER_UNIT = 10_000_000n;

export function toStroops(amount: number): bigint {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error(`Invalid Stellar asset amount: ${amount}`);
  }
  return BigInt(Math.round(amount * 10_000_000));
}

export function fromStroops(stroops: bigint): number {
  return Number(stroops) / 10_000_000;
}
