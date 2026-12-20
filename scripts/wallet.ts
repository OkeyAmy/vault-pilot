/**
 * Stellar anchor wallet tooling.
 *
 *   pnpm wallet:new     generate a fresh Stellar Ed25519 keypair
 *   pnpm wallet:status  show the public key, network, ledger and XLM balance
 *
 * The anchoring account only ever signs 1-stroop self-payment transactions
 * carrying a 32-byte MEMO_HASH of the receipt digest. It never holds or moves
 * treasury capital. Keep it separate from any settlement key.
 */
import "../src/net-tuning.js";
import { Horizon, Keypair } from "@stellar/stellar-sdk";
import { stellarNetwork } from "../src/vaults/stellar-source.js";
import { horizonUrl } from "../src/vaults/stellar-settlement.js";

function generate() {
  const kp = Keypair.random();
  const network = stellarNetwork();
  console.log("New Stellar anchoring account generated.\n");
  console.log(`  public key: ${kp.publicKey()}`);
  console.log(`  network:    ${network}\n`);
  console.log("Add this line to .env (gitignored, never commit it):\n");
  console.log(`STELLAR_ANCHOR_SECRET=${kp.secret()}\n`);
  if (network === "testnet") {
    console.log("Fund the account on Stellar Testnet via Friendbot:");
    console.log(`  curl "https://friendbot.stellar.org/?addr=${kp.publicKey()}"\n`);
  } else {
    console.log("Fund the account with at least 2 XLM on Stellar Mainnet.\n");
  }
  console.log("Verify with: pnpm wallet:status");
}

async function status() {
  const secret = process.env.STELLAR_ANCHOR_SECRET;
  if (!secret) {
    console.error("STELLAR_ANCHOR_SECRET is not set. Run `pnpm wallet:new` first.");
    process.exit(1);
  }
  let kp: Keypair;
  try {
    kp = Keypair.fromSecret(secret.trim());
  } catch {
    console.error("STELLAR_ANCHOR_SECRET is not a valid Stellar S... secret key.");
    process.exit(1);
  }

  const network = stellarNetwork();
  const server = new Horizon.Server(horizonUrl(network));

  try {
    const [account, ledgers] = await Promise.all([
      server.loadAccount(kp.publicKey()),
      server.ledgers().order("desc").limit(1).call(),
    ]);
    const native = account.balances.find((b) => b.asset_type === "native");
    const balance = native ? Number(native.balance) : 0;
    const latestLedger = ledgers.records[0]?.sequence ?? "unknown";

    console.log(`public key:    ${kp.publicKey()}`);
    console.log(`network:       ${network}`);
    console.log(`horizon:       ${horizonUrl(network)}`);
    console.log(`latest ledger: ${latestLedger}`);
    console.log(`balance:       ${balance} XLM`);

    if (balance <= 1) {
      console.log("\nBalance is low — fund the account to cover fees and base reserve:");
      if (network === "testnet") {
        console.log(`  curl "https://friendbot.stellar.org/?addr=${kp.publicKey()}"`);
      }
      process.exit(1);
    }
    console.log("\nReady to anchor on Stellar.");
  } catch (err) {
    console.error(`Account ${kp.publicKey()} could not be loaded on ${network}: ${(err as Error).message}`);
    if (network === "testnet") {
      console.log(`Fund it via Friendbot:\n  curl "https://friendbot.stellar.org/?addr=${kp.publicKey()}"`);
    }
    process.exit(1);
  }
}

const command = process.argv[2];
if (command === "new") {
  generate();
} else if (command === "status") {
  await status();
} else {
  console.error("Usage: tsx scripts/wallet.ts <new|status>");
  process.exit(1);
}
