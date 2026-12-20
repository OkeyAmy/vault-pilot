import {
  Address,
  Contract,
  Horizon,
  Keypair,
  Memo,
  TransactionBuilder,
  nativeToScVal,
  rpc as SorobanRpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { fromStroops, toStroops, type StellarNetwork } from "./types.js";
import { networkPassphrase, sorobanRpcUrl, stellarNetwork } from "./stellar-source.js";

export class SettlementError extends Error {}

export function settlementEnabled(): boolean {
  return Boolean(process.env.STELLAR_SETTLEMENT_SECRET);
}

export function horizonUrl(network: StellarNetwork = stellarNetwork()): string {
  if (process.env.STELLAR_HORIZON_URL) return process.env.STELLAR_HORIZON_URL;
  return network === "mainnet"
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org";
}

export function stellarExpertTxUrl(
  txHash: string,
  network: StellarNetwork = stellarNetwork(),
): string {
  const segment = network === "mainnet" ? "public" : "testnet";
  return `https://stellar.expert/explorer/${segment}/tx/${txHash}`;
}

function settlementKeypair(): Keypair {
  const secret = process.env.STELLAR_SETTLEMENT_SECRET;
  if (!secret) {
    throw new SettlementError("STELLAR_SETTLEMENT_SECRET is not set.");
  }
  try {
    return Keypair.fromSecret(secret.trim());
  } catch {
    throw new SettlementError("STELLAR_SETTLEMENT_SECRET must be a valid Stellar S... secret key.");
  }
}

export interface SettlementPosition {
  contractId: string;
  network: StellarNetwork;
  operatorPublicKey: string;
  xlmBalance: number;
  totalDeposits: number;
  dailySpent: number;
  maxSingleTx: number;
  dailyLimit: number;
  paused: boolean;
  receiptCount: number;
}

/** Read the Soroban treasury vault position and operator XLM balance. */
export async function readPosition(contractId: string): Promise<SettlementPosition> {
  const kp = settlementKeypair();
  const network = stellarNetwork();
  const horizon = new Horizon.Server(horizonUrl(network));
  const rpc = new SorobanRpc.Server(sorobanRpcUrl(network));

  const account = await horizon.loadAccount(kp.publicKey());
  const native = account.balances.find((b) => b.asset_type === "native");
  const xlmBalance = native ? Number(native.balance) : 0;

  const contract = new Contract(contractId);
  const simCall = async <T>(method: string): Promise<T> => {
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: networkPassphrase(network),
    })
      .addOperation(contract.call(method))
      .setTimeout(30)
      .build();
    const sim = await rpc.simulateTransaction(tx);
    if (SorobanRpc.Api.isSimulationError(sim) || !sim.result) {
      throw new SettlementError(
        `Soroban simulation failed for ${method}: ${SorobanRpc.Api.isSimulationError(sim) ? sim.error : "no result"}`,
      );
    }
    return scValToNative(sim.result.retval) as T;
  };

  const [config, totalDeposits, dailySpent, receiptCount] = await Promise.all([
    simCall<{
      max_single_tx_stroops: bigint;
      daily_limit_stroops: bigint;
      paused: boolean;
    }>("get_config"),
    simCall<bigint>("total_deposits"),
    simCall<bigint>("daily_spent"),
    simCall<bigint>("receipt_count"),
  ]);

  return {
    contractId,
    network,
    operatorPublicKey: kp.publicKey(),
    xlmBalance,
    totalDeposits: fromStroops(BigInt(totalDeposits)),
    dailySpent: fromStroops(BigInt(dailySpent)),
    maxSingleTx: fromStroops(BigInt(config.max_single_tx_stroops)),
    dailyLimit: fromStroops(BigInt(config.daily_limit_stroops)),
    paused: Boolean(config.paused),
    receiptCount: Number(receiptCount),
  };
}

export interface SettlementResult {
  action: "deposit" | "rebalance";
  amount: number;
  txHash: string;
  ledger: number;
  network: StellarNetwork;
  explorerUrl: string;
}

async function submitSorobanTx(
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  memoHash?: string,
): Promise<{ txHash: string; ledger: number; network: StellarNetwork }> {
  const kp = settlementKeypair();
  const network = stellarNetwork();
  const rpc = new SorobanRpc.Server(sorobanRpcUrl(network));
  const account = await rpc.getAccount(kp.publicKey());

  const contract = new Contract(contractId);
  const builder = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: networkPassphrase(network),
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(60);

  if (memoHash) {
    builder.addMemo(Memo.hash(memoHash));
  }

  const prepared = await rpc.prepareTransaction(builder.build());
  prepared.sign(kp);

  const sendRes = await rpc.sendTransaction(prepared);
  if (sendRes.status === "ERROR") {
    throw new SettlementError(`Soroban ${method} submission rejected: ${JSON.stringify(sendRes.errorResult)}`);
  }

  for (let i = 0; i < 30; i++) {
    const polled = await rpc.getTransaction(sendRes.hash);
    if (polled.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
      return { txHash: sendRes.hash, ledger: polled.ledger, network };
    }
    if (polled.status === SorobanRpc.Api.GetTransactionStatus.FAILED) {
      throw new SettlementError(`Soroban ${method} transaction ${sendRes.hash} failed.`);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }

  throw new SettlementError(`Timed out waiting for Soroban transaction ${sendRes.hash}.`);
}

/**
 * Deposit `assetAmount` (7-decimal Stellar asset units, e.g. USDC) into the
 * Soroban treasury vault. Opt-in manual settlement only.
 */
export async function depositToVault(
  contractId: string,
  assetAmount: number,
): Promise<SettlementResult> {
  const maxPerTx = Number(process.env.SETTLEMENT_MAX_PER_TX ?? 100);
  if (!(assetAmount > 0)) {
    throw new SettlementError(`Deposit amount must be positive, got ${assetAmount}.`);
  }
  if (assetAmount > maxPerTx) {
    throw new SettlementError(
      `Deposit of ${assetAmount} exceeds SETTLEMENT_MAX_PER_TX (${maxPerTx}).`,
    );
  }

  const kp = settlementKeypair();
  const amountStroops = toStroops(assetAmount);

  const res = await submitSorobanTx(contractId, "deposit", [
    new Address(kp.publicKey()).toScVal(),
    nativeToScVal(amountStroops, { type: "i128" }),
  ]);

  return {
    action: "deposit",
    amount: assetAmount,
    txHash: res.txHash,
    ledger: res.ledger,
    network: res.network,
    explorerUrl: stellarExpertTxUrl(res.txHash, res.network),
  };
}

/**
 * Rebalance `assetAmount` from the Soroban treasury vault to `targetVault`,
 * anchoring the 32-byte `memoHash` both in the contract receipt ledger and as
 * a native Stellar MEMO_HASH.
 */
export async function rebalanceVault(params: {
  contractId: string;
  targetVault: string;
  assetAmount: number;
  memoHash: string;
  strategyTag: string;
}): Promise<SettlementResult> {
  const { contractId, targetVault, assetAmount, memoHash, strategyTag } = params;
  if (!/^[0-9a-fA-F]{64}$/.test(memoHash)) {
    throw new SettlementError(`memoHash must be a 32-byte hex digest, got ${memoHash}.`);
  }
  if (!(assetAmount > 0)) {
    throw new SettlementError(`Rebalance amount must be positive, got ${assetAmount}.`);
  }

  const kp = settlementKeypair();
  const amountStroops = toStroops(assetAmount);
  const memoBytes = Buffer.from(memoHash, "hex");

  const res = await submitSorobanTx(
    contractId,
    "rebalance",
    [
      new Address(kp.publicKey()).toScVal(),
      new Address(targetVault).toScVal(),
      nativeToScVal(amountStroops, { type: "i128" }),
      nativeToScVal(memoBytes, { type: "bytes" }),
      nativeToScVal(strategyTag, { type: "symbol" }),
    ],
    memoHash,
  );

  return {
    action: "rebalance",
    amount: assetAmount,
    txHash: res.txHash,
    ledger: res.ledger,
    network: res.network,
    explorerUrl: stellarExpertTxUrl(res.txHash, res.network),
  };
}
