import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Memo,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  networkPassphrase,
  stellarNetwork,
} from "../vaults/stellar-source.js";
import { horizonUrl, stellarExpertTxUrl } from "../vaults/stellar-settlement.js";
import type { StellarNetwork } from "../vaults/types.js";

export interface AnchorResult {
  txHash: string;
  ledger: number;
  network: StellarNetwork;
  explorerUrl: string;
}

export class AnchorError extends Error {}

export function anchoringEnabled(): boolean {
  return Boolean(process.env.STELLAR_ANCHOR_SECRET);
}

export function anchorNetwork(): StellarNetwork {
  return stellarNetwork();
}

export function explorerUrl(txHash: string, network: StellarNetwork = stellarNetwork()): string {
  return stellarExpertTxUrl(txHash, network);
}

function anchorKeypair(): Keypair {
  const secret = process.env.STELLAR_ANCHOR_SECRET;
  if (!secret) {
    throw new AnchorError("STELLAR_ANCHOR_SECRET is not set.");
  }
  try {
    return Keypair.fromSecret(secret.trim());
  } catch {
    throw new AnchorError("STELLAR_ANCHOR_SECRET must be a valid Stellar S... secret key.");
  }
}

export function anchorAddress(): string {
  return anchorKeypair().publicKey();
}

/**
 * Publishes a 32-byte receipt SHA-256 hash on Stellar as a native `MEMO_HASH`
 * on a 1-stroop (0.0000001 XLM) self-payment transaction.
 *
 * Stellar transactions settle in ~5 seconds for ~0.00001 XLM and carry a
 * first-class 32-byte `MEMO_HASH` field that anyone can independently verify
 * via Horizon (`GET /transactions/{hash}`) using `scripts/verify.py --rpc`.
 */
export async function anchorReceiptHash(receiptHash: string): Promise<AnchorResult> {
  if (!/^[0-9a-f]{64}$/i.test(receiptHash)) {
    throw new AnchorError(`receiptHash is not a 32-byte hex digest: ${receiptHash}`);
  }

  const kp = anchorKeypair();
  const network = stellarNetwork();
  const server = new Horizon.Server(horizonUrl(network));
  const account = await server.loadAccount(kp.publicKey());

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: networkPassphrase(network),
  })
    .addOperation(
      Operation.payment({
        destination: kp.publicKey(),
        asset: Asset.native(),
        amount: "0.0000001", // 1 stroop self-payment
      }),
    )
    .addMemo(Memo.hash(receiptHash))
    .setTimeout(60)
    .build();

  tx.sign(kp);

  const submitted = await server.submitTransaction(tx);
  const txHash = submitted.hash;
  const ledger = submitted.ledger;

  return {
    txHash,
    ledger,
    network,
    explorerUrl: explorerUrl(txHash, network),
  };
}

/** Native XLM balance of the anchoring account (in XLM, 7-decimal float). */
export async function anchorBalanceXlm(): Promise<number> {
  const kp = anchorKeypair();
  const server = new Horizon.Server(horizonUrl());
  const account = await server.loadAccount(kp.publicKey());
  const native = account.balances.find((b) => b.asset_type === "native");
  return native ? Number(native.balance) : 0;
}
