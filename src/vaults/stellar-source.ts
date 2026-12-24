import {
  Account,
  Contract,
  Networks,
  StrKey,
  TransactionBuilder,
  rpc as SorobanRpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fromStroops, type StellarNetwork, type VaultDef, type VaultYield } from "./types.js";

export class StellarSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StellarSourceError";
  }
}

const DEFAULT_HISTORY_PATH = "data/stellar-vault-history.json";
const DUMMY_SOURCE_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export interface BalancePoint {
  at: string;
  totalDeposits: number;
}

type History = Record<string, BalancePoint[]>;

export type SorobanRpcClient = Pick<SorobanRpc.Server, "simulateTransaction">;

export interface SorobanSourceOptions {
  rpcServer?: SorobanRpcClient;
  rpcUrl?: string;
  network?: StellarNetwork;
  historyPath?: string;
  now?: Date;
}

function resolveHistoryPath(override?: string): string {
  return override ?? process.env.STELLAR_HISTORY_PATH ?? DEFAULT_HISTORY_PATH;
}

function minWindowHours(): number {
  const parsed = Number(process.env.STELLAR_MIN_YIELD_WINDOW_HOURS ?? 6);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 6;
}

function minSampleGapMs(): number {
  const parsed = Number(process.env.STELLAR_MIN_SAMPLE_GAP_MINUTES ?? 5);
  const minutes = Number.isFinite(parsed) && parsed >= 0 ? parsed : 5;
  return minutes * 60 * 1000;
}

function loadHistory(path: string): History {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as History;
  } catch {
    return {};
  }
}

function saveHistory(path: string, history: History): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(history, null, 2) + "\n", "utf-8");
}

export function stellarNetwork(): StellarNetwork {
  const raw = (process.env.STELLAR_NETWORK ?? "testnet").toLowerCase();
  if (raw === "mainnet" || raw === "public") return "mainnet";
  return "testnet";
}

export function networkPassphrase(network: StellarNetwork = stellarNetwork()): string {
  return network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
}

export function sorobanRpcUrl(network: StellarNetwork = stellarNetwork()): string {
  if (process.env.STELLAR_SOROBAN_RPC_URL) return process.env.STELLAR_SOROBAN_RPC_URL;
  return network === "mainnet"
    ? "https://soroban-mainnet.stellar.org"
    : "https://soroban-testnet.stellar.org";
}

function createSorobanServer(url: string): SorobanRpc.Server {
  return new SorobanRpc.Server(url, { allowHttp: url.startsWith("http://") });
}

export interface SorobanVaultState {
  vaultId: string;
  contractId: string;
  totalDeposits: number;
  receiptCount: number;
  paused: boolean;
  observedAt: string;
}

async function simulateReadOnly<T>(
  server: SorobanRpcClient,
  vaultId: string,
  contractId: string,
  method: string,
  network: StellarNetwork,
): Promise<T> {
  const contract = new Contract(contractId);
  const source = new Account(DUMMY_SOURCE_ACCOUNT, "0");
  const tx = new TransactionBuilder(source, {
    fee: "100",
    networkPassphrase: networkPassphrase(network),
  })
    .addOperation(contract.call(method))
    .setTimeout(30)
    .build();

  let sim: SorobanRpc.Api.SimulateTransactionResponse;
  try {
    sim = await server.simulateTransaction(tx);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new StellarSourceError(
      `Soroban RPC request failed for vault "${vaultId}" (${contractId}.${method}): ${detail}`,
    );
  }

  if (SorobanRpc.Api.isSimulationError(sim)) {
    throw new StellarSourceError(
      `Soroban simulation failed for vault "${vaultId}" (${contractId}.${method}): ${sim.error}`,
    );
  }
  if (!sim.result || !sim.result.retval) {
    throw new StellarSourceError(
      `Soroban simulation returned no result for vault "${vaultId}" (${contractId}.${method})`,
    );
  }
  return scValToNative(sim.result.retval) as T;
}

/** Live Soroban treasury vault state, read via Soroban RPC simulation (no gas required). */
export async function readSorobanVaultState(
  vault: VaultDef,
  options: SorobanSourceOptions = {},
): Promise<SorobanVaultState> {
  if (!vault.contractId) {
    throw new StellarSourceError(`Vault "${vault.vaultId}" has no Soroban contractId configured.`);
  }
  if (!StrKey.isValidContract(vault.contractId)) {
    throw new StellarSourceError(
      `Vault "${vault.vaultId}" has an invalid Soroban contractId "${vault.contractId}".`,
    );
  }

  const network = options.network ?? stellarNetwork();
  const server = options.rpcServer ?? createSorobanServer(options.rpcUrl ?? sorobanRpcUrl(network));

  const [totalDepositsRaw, receiptCountRaw, config] = await Promise.all([
    simulateReadOnly<bigint | number | string>(
      server,
      vault.vaultId,
      vault.contractId,
      "total_deposits",
      network,
    ),
    simulateReadOnly<bigint | number | string>(
      server,
      vault.vaultId,
      vault.contractId,
      "receipt_count",
      network,
    ),
    simulateReadOnly<{ paused?: boolean }>(
      server,
      vault.vaultId,
      vault.contractId,
      "get_config",
      network,
    ),
  ]);

  const depositsStroops = BigInt(totalDepositsRaw);
  if (depositsStroops < 0n) {
    throw new StellarSourceError(
      `Vault "${vault.vaultId}" (${vault.contractId}) reported negative total_deposits: ${depositsStroops.toString()}`,
    );
  }

  return {
    vaultId: vault.vaultId,
    contractId: vault.contractId,
    totalDeposits: fromStroops(depositsStroops),
    receiptCount: Number(receiptCountRaw),
    paused: Boolean(config?.paused),
    observedAt: (options.now ?? new Date()).toISOString(),
  };
}

/**
 * Annualized yield implied by the change in deposits-per-unit since the earliest
 * recorded sample. Returns null when there is not yet enough history — the
 * agent is told "unknown", never a fabricated number.
 */
export function impliedApyBps(history: BalancePoint[], current: BalancePoint): number | null {
  const earliest = history[0];
  if (!earliest || earliest.totalDeposits <= 0) return null;

  const elapsedMs = new Date(current.at).getTime() - new Date(earliest.at).getTime();
  if (elapsedMs < minWindowHours() * 60 * 60 * 1000) return null;
  if (current.totalDeposits === earliest.totalDeposits) return null;

  const growth = current.totalDeposits / earliest.totalDeposits - 1;
  const periodsPerYear = (365 * 24 * 60 * 60 * 1000) / elapsedMs;
  return Math.round(growth * periodsPerYear * 10_000);
}

function shouldRecord(series: BalancePoint[], point: BalancePoint): boolean {
  const last = series[series.length - 1];
  if (!last) return true;
  if (last.totalDeposits !== point.totalDeposits) return true;
  return new Date(point.at).getTime() - new Date(last.at).getTime() >= minSampleGapMs();
}

/**
 * Reads every configured Soroban vault onchain, appends this observation to the
 * local history, and derives an APY when sufficient history exists.
 */
export async function fetchStellarYields(
  vaults: VaultDef[],
  options: SorobanSourceOptions = {},
): Promise<VaultYield[]> {
  const historyPath = resolveHistoryPath(options.historyPath);
  const history = loadHistory(historyPath);
  const results: VaultYield[] = [];

  for (const vault of vaults) {
    const state = await readSorobanVaultState(vault, options);
    const point: BalancePoint = { at: state.observedAt, totalDeposits: state.totalDeposits };
    const series = history[vault.vaultId] ?? [];
    const apyBps = state.paused ? null : impliedApyBps(series, point);

    if (shouldRecord(series, point)) {
      series.push(point);
      history[vault.vaultId] = series.slice(-500);
    }

    results.push({
      vaultId: vault.vaultId,
      poolId: state.contractId,
      apyBps: apyBps ?? 0,
      apyKnown: apyBps !== null,
      tvlUsd: state.totalDeposits,
      totalDeposits: state.totalDeposits,
      observedAt: state.observedAt,
    });
  }

  saveHistory(historyPath, history);
  return results;
}
