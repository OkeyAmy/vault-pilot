import {
  Account,
  Contract,
  Networks,
  TransactionBuilder,
  rpc as SorobanRpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fromStroops, type StellarNetwork, type VaultDef, type VaultYield } from "./types.js";

export class StellarSourceError extends Error {}

const HISTORY_PATH =
  process.env.STELLAR_HISTORY_PATH ?? "data/stellar-vault-history.json";

const DUMMY_SOURCE_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

interface BalancePoint {
  at: string;
  totalDeposits: number;
}

type History = Record<string, BalancePoint[]>;

function loadHistory(): History {
  if (!existsSync(HISTORY_PATH)) return {};
  try {
    return JSON.parse(readFileSync(HISTORY_PATH, "utf-8")) as History;
  } catch {
    return {};
  }
}

function saveHistory(history: History): void {
  mkdirSync(dirname(HISTORY_PATH), { recursive: true });
  writeFileSync(HISTORY_PATH, JSON.stringify(history, null, 2) + "\n", "utf-8");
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

export interface SorobanVaultState {
  vaultId: string;
  contractId: string;
  totalDeposits: number;
  receiptCount: number;
  paused: boolean;
  observedAt: string;
}

async function simulateReadOnly<T>(
  server: SorobanRpc.Server,
  contractId: string,
  method: string,
): Promise<T> {
  const contract = new Contract(contractId);
  const source = new Account(DUMMY_SOURCE_ACCOUNT, "0");
  const tx = new TransactionBuilder(source, {
    fee: "100",
    networkPassphrase: networkPassphrase(),
  })
    .addOperation(contract.call(method))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (SorobanRpc.Api.isSimulationError(sim)) {
    throw new StellarSourceError(`Soroban simulation failed for ${contractId}.${method}: ${sim.error}`);
  }
  if (!sim.result) {
    throw new StellarSourceError(`Soroban simulation returned no result for ${contractId}.${method}`);
  }
  return scValToNative(sim.result.retval) as T;
}

/** Live Soroban treasury vault state, read via Soroban RPC simulation (no gas required). */
export async function readSorobanVaultState(vault: VaultDef): Promise<SorobanVaultState> {
  if (!vault.contractId) {
    throw new StellarSourceError(`Vault "${vault.vaultId}" has no Soroban contractId configured.`);
  }
  const server = new SorobanRpc.Server(sorobanRpcUrl());

  const [totalDepositsRaw, receiptCountRaw, config] = await Promise.all([
    simulateReadOnly<bigint>(server, vault.contractId, "total_deposits"),
    simulateReadOnly<bigint>(server, vault.contractId, "receipt_count"),
    simulateReadOnly<{ paused: boolean }>(server, vault.contractId, "get_config"),
  ]);

  return {
    vaultId: vault.vaultId,
    contractId: vault.contractId,
    totalDeposits: fromStroops(BigInt(totalDepositsRaw)),
    receiptCount: Number(receiptCountRaw),
    paused: Boolean(config?.paused),
    observedAt: new Date().toISOString(),
  };
}

/**
 * Annualized yield implied by the change in deposits-per-unit since the earliest
 * recorded sample. Returns null when there is not yet enough history — the
 * agent is told "unknown", never a fabricated number.
 */
const MIN_WINDOW_HOURS = Number(process.env.STELLAR_MIN_YIELD_WINDOW_HOURS ?? 6);

export function impliedApyBps(history: BalancePoint[], current: BalancePoint): number | null {
  const earliest = history[0];
  if (!earliest || earliest.totalDeposits <= 0) return null;

  const elapsedMs = new Date(current.at).getTime() - new Date(earliest.at).getTime();
  if (elapsedMs < MIN_WINDOW_HOURS * 60 * 60 * 1000) return null;
  if (current.totalDeposits === earliest.totalDeposits) return null;

  const growth = current.totalDeposits / earliest.totalDeposits - 1;
  const periodsPerYear = (365 * 24 * 60 * 60 * 1000) / elapsedMs;
  return Math.round(growth * periodsPerYear * 10_000);
}

const MIN_SAMPLE_GAP_MS = Number(process.env.STELLAR_MIN_SAMPLE_GAP_MINUTES ?? 5) * 60 * 1000;

function shouldRecord(series: BalancePoint[], point: BalancePoint): boolean {
  const last = series[series.length - 1];
  if (!last) return true;
  if (last.totalDeposits !== point.totalDeposits) return true;
  return new Date(point.at).getTime() - new Date(last.at).getTime() >= MIN_SAMPLE_GAP_MS;
}

/**
 * Reads every configured Soroban vault onchain, appends this observation to the
 * local history, and derives an APY when sufficient history exists.
 */
export async function fetchStellarYields(vaults: VaultDef[]): Promise<VaultYield[]> {
  const history = loadHistory();
  const results: VaultYield[] = [];

  for (const vault of vaults) {
    const state = await readSorobanVaultState(vault);
    const point: BalancePoint = { at: state.observedAt, totalDeposits: state.totalDeposits };
    const series = history[vault.vaultId] ?? [];
    const apyBps = impliedApyBps(series, point);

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

  saveHistory(history);
  return results;
}
