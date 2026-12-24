import { StrKey } from "@stellar/stellar-sdk";
import type { VaultDef, VaultYield } from "./types.js";
import {
  StellarSourceError,
  fetchStellarYields,
  type SorobanSourceOptions,
} from "./stellar-source.js";

export class YieldSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "YieldSourceError";
  }
}

export interface FetchYieldsOptions extends SorobanSourceOptions {
  fetchImpl?: typeof fetch;
}

interface LlamaPool {
  pool: string;
  apy: number | null;
  apyBase: number | null;
  tvlUsd: number | null;
  project: string;
  symbol: string;
  chain: string;
}

interface LlamaChartPoint {
  timestamp: string;
  apy: number | null;
  tvlUsd: number | null;
}

const DEFAULT_BASE = "https://yields.llama.fi";

function baseUrl(): string {
  return process.env.YIELD_SOURCE_BASE_URL ?? DEFAULT_BASE;
}

const POOLS_CACHE_TTL_MS = 60_000;
let poolsCache: { fetchedAt: number; byPoolId: Map<string, LlamaPool> } | null = null;

export function clearYieldPoolsCache(): void {
  poolsCache = null;
}

async function fetchPools(fetchImpl: typeof fetch = fetch): Promise<Map<string, LlamaPool>> {
  if (!fetchImpl || fetchImpl === fetch) {
    if (poolsCache && Date.now() - poolsCache.fetchedAt < POOLS_CACHE_TTL_MS) {
      return poolsCache.byPoolId;
    }
  }
  const response = await fetchImpl(`${baseUrl()}/pools`);
  if (!response.ok) {
    throw new YieldSourceError(`Yield source /pools returned ${response.status}`);
  }
  const payload = (await response.json()) as { data: LlamaPool[] };
  const byPoolId = new Map(payload.data.map((p) => [p.pool, p]));
  if (fetchImpl === fetch) {
    poolsCache = { fetchedAt: Date.now(), byPoolId };
  }
  return byPoolId;
}

export async function fetchCurrentYields(
  vaults: VaultDef[],
  options: FetchYieldsOptions = {},
): Promise<VaultYield[]> {
  const sorobanVaults = vaults.filter((v) => v.source === "soroban");
  const indexVaults = vaults.filter((v) => v.source !== "soroban");

  for (const v of sorobanVaults) {
    if (!v.contractId) {
      throw new YieldSourceError(
        `Soroban vault "${v.vaultId}" is missing a required \`contractId\`.`,
      );
    }
    if (!StrKey.isValidContract(v.contractId)) {
      throw new YieldSourceError(
        `Soroban vault "${v.vaultId}" has an invalid Soroban contractId "${v.contractId}".`,
      );
    }
  }

  const readSoroban = async (): Promise<VaultYield[]> => {
    if (sorobanVaults.length === 0) return [];
    try {
      return await fetchStellarYields(sorobanVaults, options);
    } catch (err) {
      if (err instanceof YieldSourceError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      const prefix = err instanceof StellarSourceError ? "Soroban yield adapter error: " : "";
      throw new YieldSourceError(`${prefix}${msg}`);
    }
  };

  const [sorobanYields, indexYields] = await Promise.all([
    readSoroban(),
    indexVaults.length > 0 ? fetchIndexYields(indexVaults, options.fetchImpl) : Promise.resolve([]),
  ]);

  const byId = new Map([...sorobanYields, ...indexYields].map((y) => [y.vaultId, y]));
  return vaults.map((v) => {
    const found = byId.get(v.vaultId);
    if (!found) throw new YieldSourceError(`No yield resolved for vault "${v.vaultId}".`);
    return found;
  });
}

/** Current live APY + TVL for index-sourced vaults. */
async function fetchIndexYields(
  vaults: VaultDef[],
  fetchImpl: typeof fetch = fetch,
): Promise<VaultYield[]> {
  const byPoolId = await fetchPools(fetchImpl);
  const observedAt = new Date().toISOString();

  return vaults.map((vault) => {
    if (!vault.poolId) {
      throw new YieldSourceError(`Vault "${vault.vaultId}" has no poolId configured.`);
    }
    const pool = byPoolId.get(vault.poolId);
    if (!pool) {
      throw new YieldSourceError(
        `Vault "${vault.vaultId}" references pool ${vault.poolId}, which the yield source does not list.`,
      );
    }
    const apy = pool.apy ?? pool.apyBase;
    if (apy === null || apy === undefined) {
      throw new YieldSourceError(`Pool ${vault.poolId} reported no APY.`);
    }
    return {
      vaultId: vault.vaultId,
      poolId: vault.poolId,
      apyBps: Math.round(apy * 100),
      apyKnown: true,
      tvlUsd: pool.tvlUsd ?? 0,
      observedAt,
    };
  });
}

export async function fetchHistoricalYields(
  vaults: VaultDef[],
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, Record<string, number>>> {
  const series: Record<string, Record<string, number>> = {};

  for (const vault of vaults) {
    if (!vault.poolId) continue;
    const response = await fetchImpl(`${baseUrl()}/chart/${vault.poolId}`);
    if (!response.ok) {
      throw new YieldSourceError(
        `Yield source /chart/${vault.poolId} returned ${response.status}`,
      );
    }
    const payload = (await response.json()) as { data: LlamaChartPoint[] };
    const byDate: Record<string, number> = {};
    for (const point of payload.data) {
      const apy = point.apy;
      if (apy === null || apy === undefined) continue;
      const date = point.timestamp.slice(0, 10);
      byDate[date] = Math.round(apy * 100);
    }
    series[vault.vaultId] = byDate;
  }

  return series;
}
