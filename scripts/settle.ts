/**
 * Manual opt-in settlement against a deployed Soroban TreasuryVault contract.
 *
 *   pnpm settle status
 *   pnpm settle deposit <amount_usdc>
 *   pnpm settle rebalance <target_vault_id> <amount_usdc> <memo_hash_hex> [strategy_tag]
 *
 * Nothing here runs automatically: the autonomous scheduler never moves funds.
 */
import "../src/net-tuning.js";
import { loadPolicy } from "../src/config/load-policy.js";
import {
  readPosition,
  depositToVault,
  rebalanceVault,
  settlementEnabled,
} from "../src/vaults/stellar-settlement.js";

function vaultContractId(): string {
  if (process.env.STELLAR_VAULT_CONTRACT_ID) {
    return process.env.STELLAR_VAULT_CONTRACT_ID;
  }
  const vault = loadPolicy().vaults.find((v) => v.source === "soroban" && v.contractId);
  if (!vault?.contractId) {
    throw new Error(
      'Set STELLAR_VAULT_CONTRACT_ID or configure a vault with source "soroban" in policy.yaml.',
    );
  }
  return vault.contractId;
}

async function status() {
  const contractId = vaultContractId();
  const position = await readPosition(contractId);
  console.log(`contract:         ${position.contractId} (Stellar ${position.network})`);
  console.log(`operator:         ${position.operatorPublicKey}`);
  console.log(`xlm balance:      ${position.xlmBalance} XLM`);
  console.log(`paused:           ${position.paused}`);
  console.log(`total deposits:   ${position.totalDeposits}`);
  console.log(`daily spent:      ${position.dailySpent} / ${position.dailyLimit}`);
  console.log(`max single tx:    ${position.maxSingleTx}`);
  console.log(`receipt count:    ${position.receiptCount}`);
}

const [command, arg1, arg2, arg3, arg4] = process.argv.slice(2);

if (!settlementEnabled()) {
  console.error(
    "STELLAR_SETTLEMENT_SECRET is not set. Settlement is opt-in because it submits Soroban transactions.",
  );
  process.exit(1);
}

if (command === "status") {
  await status();
} else if (command === "deposit") {
  const amount = Number(arg1);
  if (!Number.isFinite(amount) || amount <= 0) {
    console.error("Usage: pnpm settle deposit <positive amount>");
    process.exit(1);
  }
  const result = await depositToVault(vaultContractId(), amount);
  console.log(`deposit of ${result.amount} confirmed in ledger ${result.ledger}`);
  console.log(`  ${result.explorerUrl}\n`);
  await status();
} else if (command === "rebalance") {
  const targetVault = arg1;
  const amount = Number(arg2);
  const memoHash = arg3;
  const strategyTag = arg4 ?? "rebalance";
  if (!targetVault || !Number.isFinite(amount) || amount <= 0 || !memoHash) {
    console.error(
      "Usage: pnpm settle rebalance <target_vault_address> <positive amount> <64-hex-memo-hash> [strategy_tag]",
    );
    process.exit(1);
  }
  const result = await rebalanceVault({
    contractId: vaultContractId(),
    targetVault,
    assetAmount: amount,
    memoHash,
    strategyTag,
  });
  console.log(`rebalance of ${result.amount} confirmed in ledger ${result.ledger}`);
  console.log(`  ${result.explorerUrl}\n`);
  await status();
} else {
  console.error("Usage: pnpm settle <status|deposit|rebalance> [args...]");
  process.exit(1);
}
