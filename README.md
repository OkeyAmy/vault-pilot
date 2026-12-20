# Vault-Pilot

> **Autonomous RWA treasury agent on Stellar with deterministic onchain/offchain guardrails and `MEMO_HASH` decision anchoring.**

Vault-Pilot runs multi-arm AI allocation tournaments across tokenized real-world asset (RWA) yield vaults, enforcing a model-independent deterministic guard chain before any capital move is approved. Every decision's canonical SHA-256 receipt is anchored on Stellar via native 32-byte `MEMO_HASH` before outcomes are known, while the `TreasuryVault` Soroban smart contract enforces hard per-transaction and rolling 24-hour spend ceilings onchain.

---

## What It Does / Key Features

- **Multi-Arm AI Treasury Tournaments:** Evaluates competing LLM model arms on identical live RWA yield snapshots (`BENJI`, `USDY`, `USDC` private credit, `USDS` structured credit) and tracks performance on a live leaderboard (`src/tournament.ts`, `src/storage/leaderboard.ts`).
- **Deterministic Model-Independent Guard Chain:** Enforces `max_allocation_per_vault` (40%), `gross_cap` (1.0), pinned vault allowlists, and `min_rebalance_spread_bps` (15 bps) in `src/reasoning/guard-chain.ts`—rejecting non-compliant proposals regardless of model confidence.
- **Tamper-Evident `MEMO_HASH` Anchoring:** Computes a canonical SHA-256 digest of every epoch receipt and anchors it on Stellar in a 1-stroop self-payment transaction (`src/storage/anchor.ts`), independently verifiable via `python3 scripts/verify.py --all --rpc`.
- **Non-Custodial Soroban `TreasuryVault` Contract:** Enforces single-transaction caps, rolling 24-hour daily rebalance ceilings, an admin `pause`/`unpause` kill-switch, and a gapless onchain receipt ledger (`stellar/contracts/treasury-vault`).
- **Opt-In Manual Settlement CLI:** The autonomous scheduler never moves funds automatically; operators explicitly execute `pnpm settle status | deposit | rebalance` against a deployed Soroban vault (`scripts/settle.ts`).
- **Full-Stack React + Vite Dashboard:** Live UI (`ui/`) displaying tournament standings, vault allocations, policy guardrails, and verifiable onchain receipt trails.

---

## Why Stellar & Soroban

- **Native Institutional RWA Rails:** Tokenized treasuries and regulated credit assets (such as BENJI, USDY, and USDC SACs) settle natively on Stellar with 7-decimal stroop precision and built-in compliance controls.
- **First-Class 32-Byte `MEMO_HASH` Anchoring:** Every epoch decision's SHA-256 digest fits directly into Stellar's native `MEMO_HASH` transaction field with ~5-second finality and ~0.00001 XLM fees—auditable by anyone against Horizon with zero dependencies.
- **Soroban Onchain Guardrails & Receipt Telemetry:** `TreasuryVault` enforces hard spend ceilings and emits structured `#[contractevent]` logs (`DepositedEvent`, `RebalancedEvent`, `ReceiptRecordedEvent`, `PauseStateEvent`) directly on the Stellar ledger.

---

## Architecture

```mermaid
flowchart TB
  Feeds["Live RWA Yield Feeds<br/>(src/vaults/yield-source.ts & stellar-source.ts)"] --> Tournament["Multi-Arm AI Tournament<br/>(src/tournament.ts)"]
  Tournament --> Guard["Deterministic Guard Chain<br/>(src/reasoning/guard-chain.ts)<br/>max 40% · gross ≤ 1.0 · spread ≥ 15 bps"]
  Guard --> Receipt["Canonical Receipt + SHA-256<br/>(src/storage/receipts.ts)"]
  Receipt --> Anchor["Stellar MEMO_HASH Anchor<br/>(src/storage/anchor.ts)<br/>Verified by scripts/verify.py --rpc"]
  Receipt -. "Opt-in via pnpm settle" .-> Vault["Soroban TreasuryVault Contract<br/>(stellar/contracts/treasury-vault)<br/>single-tx cap · 24h cap · pause · receipts"]
  Receipt --> API["HTTP API + React UI<br/>(src/api.ts & ui/)"]
```

### Repository Module Map

| Path                                  | Purpose                                                                                  |
| ------------------------------------- | ---------------------------------------------------------------------------------------- |
| `stellar/contracts/treasury-vault/`   | Soroban Rust smart contract (`TreasuryVault`) and unit tests (`src/lib.rs`, `src/test.rs`) |
| `src/config/`                         | `policy.yaml` RWA vault policy and Zod policy validator (`load-policy.ts`)               |
| `src/reasoning/`                      | Decision schema, deterministic guard chain (`guard-chain.ts`), model configs & Serv client |
| `src/vaults/`                         | Live RWA yield fetcher (`yield-source.ts`), Soroban RPC reader (`stellar-source.ts`), settlement client (`stellar-settlement.ts`) |
| `src/storage/`                        | Canonical receipt hashing (`receipts.ts`), Stellar `MEMO_HASH` anchor (`anchor.ts`), portfolio & leaderboard |
| `src/api.ts`, `src/epoch-runner.ts`   | HTTP read API, autonomous epoch scheduler (`scheduler.ts`), tournament runner (`tournament.ts`), OpenServ agent (`agent.ts`) |
| `scripts/`                            | `wallet.ts` (keypairs), `settle.ts` (opt-in Soroban CLI), `verify.py` (Horizon verifier), `benchmark.py` (baseline scorer) |
| `ui/`                                 | React 19 + Vite + Tailwind dashboard (`Home`, `Tournament`, `Receipts`, `PolicyPage`)    |
| `test/unit/`                          | Vitest unit test suite (guard chain, leaderboard, portfolio, receipt hashes, Stellar vaults) |

---

## Soroban Smart Contract Reference

**Contract:** `TreasuryVault` (`stellar/contracts/treasury-vault/src/lib.rs`)  
**SDK:** `soroban-sdk = "23"` (operates on any SEP-41 Stellar Asset Contract)

### Exported Functions

| Function | Auth | Description |
| -------- | ---- | ----------- |
| `initialize(admin, operator, asset, max_single_tx_stroops, daily_limit_stroops)` | `admin` | Configures vault roles, SAC asset address, and deterministic single-tx / daily spend caps in stroops. |
| `deposit(depositor, amount_stroops) -> Result<i128, VaultError>` | `depositor` | Transfers SAC asset into the vault, updates per-depositor & total balances, and emits `DepositedEvent`. |
| `rebalance(operator, target_vault, amount_stroops, memo_hash, strategy_tag) -> Result<u64, VaultError>` | `operator` | Transfers capital to `target_vault` while enforcing `!paused`, single-tx cap, and rolling 24h daily limit; records a gapless receipt and emits `RebalancedEvent` + `ReceiptRecordedEvent`. |
| `record_receipt(operator, action_type, asset, amount_stroops, memo_hash, rationale_hash) -> Result<u64, VaultError>` | `operator` | Appends a tamper-evident receipt with a 1-based gapless sequence number and emits `ReceiptRecordedEvent`. |
| `pause(admin)` / `unpause(admin)` | `admin` | Emergency kill-switch halting or resuming deposits, rebalances, and receipt recording. |
| `get_receipt(sequence)` / `receipt_count()` | Read-only | Fetch an individual receipt by 1-based sequence number or query total receipt count. |
| `get_config()` / `total_deposits()` / `balance_of(depositor)` / `daily_spent()` | Read-only | Inspect vault configuration, total/per-depositor balances, and current UTC day spend. |

### Contract Test & Build Commands

```bash
# Run Soroban contract unit tests
cargo test --manifest-path stellar/Cargo.toml

# Build optimized WASM artifact
cd stellar && stellar contract build
```

---

## Quickstart & Verification

### Prerequisites

- **Node.js 22+** and **pnpm 11+**
- **Rust** toolchain with `wasm32v1-none` target and [Stellar CLI](https://developers.stellar.org/docs/tools/cli)
- **Python 3.9+** (for standalone `scripts/verify.py` and `scripts/benchmark.py`)

### 1. Install & Configure

```bash
pnpm install
cp .env.example .env
# Set SERV_API_KEY in .env (for live tournament model runs)
```

### 2. Generate & Fund a Stellar Testnet Anchoring Account (Optional)

```bash
pnpm wallet:new
# Copy STELLAR_ANCHOR_SECRET=S... into .env, then fund via Friendbot:
curl "https://friendbot.stellar.org/?addr=<YOUR_G_PUBLIC_KEY>"
pnpm wallet:status
```

### 3. Run Locally

```bash
# Run API + autonomous epoch scheduler + React UI
pnpm dev

# Trigger a single tournament epoch from CLI
pnpm epoch

# Verify all receipts locally and against Stellar Horizon MEMO_HASH
python3 scripts/verify.py --all
python3 scripts/verify.py --all --rpc
```

### 4. Manual Soroban Settlement (Opt-In)

```bash
# Configure STELLAR_VAULT_CONTRACT_ID and STELLAR_SETTLEMENT_SECRET in .env
pnpm settle status
pnpm settle deposit 25
pnpm settle rebalance <TARGET_ADDRESS> 10 <64_HEX_RECEIPT_HASH> benji
```

### 5. Full Verification Suite

```bash
# Soroban smart contract unit tests & WASM build
cargo test --manifest-path stellar/Cargo.toml
cd stellar && stellar contract build && cd ..

# TypeScript typecheck, Vitest unit suite, and full backend + UI build
pnpm typecheck
pnpm test
pnpm build:all
```

---

## Drips Stellar Wave Roadmap


| Tier | Points | Count | Focus Areas |
| ---- | ------ | ----- | ----------- |
| **Trivial** (`trivial`, `good first issue`) | 100 pts | 3 | Receipt CSV/JSON export in UI, `runGuardChain` boundary unit tests, `--json` output mode in `scripts/verify.py` |
| **Medium** (`medium`) | 150 pts | 4 | `TreasuryVault` `withdraw` & `update_limits`, on-chain target vault allowlist, `MEMO_HASH` retry/backoff, live `/api/vault-status` UI widget |
| **High** (`high`) | 200 pts | 3 | Live Soroban yield adapter (`source: "soroban"`), Freighter wallet signing in UI, risk-adjusted multi-epoch benchmark & leaderboard analytics |

See [CONTRIBUTING.md](CONTRIBUTING.md) for Drips Wave application rules and PR validation requirements.

---

## License

MIT — see [LICENSE](LICENSE).
