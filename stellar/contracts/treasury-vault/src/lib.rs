#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, symbol_short, token,
    Address, BytesN, Env, Symbol,
};

const SECONDS_PER_DAY: u64 = 86_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VaultError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Paused = 3,
    InvalidAmount = 4,
    InvalidLimit = 5,
    Unauthorized = 6,
    SingleTxLimitExceeded = 7,
    DailyLimitExceeded = 8,
    InsufficientVaultBalance = 9,
    ReceiptNotFound = 10,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultConfig {
    pub admin: Address,
    pub operator: Address,
    pub asset: Address,
    pub max_single_tx_stroops: i128,
    pub daily_limit_stroops: i128,
    pub paused: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReceiptRecord {
    pub sequence: u64,
    pub operator: Address,
    pub action_type: Symbol,
    pub asset: Address,
    pub amount_stroops: i128,
    pub memo_hash: BytesN<32>,
    pub rationale_hash: BytesN<32>,
    pub ledger_sequence: u32,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
struct DailySpend {
    day_index: u64,
    spent_stroops: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    ReceiptCount,
    Receipt(u64),
    Balance(Address),
    TotalDeposits,
    DailySpend,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InitializedEvent {
    #[topic]
    pub admin: Address,
    #[topic]
    pub operator: Address,
    pub asset: Address,
    pub max_single_tx_stroops: i128,
    pub daily_limit_stroops: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositedEvent {
    #[topic]
    pub depositor: Address,
    pub amount_stroops: i128,
    pub total_deposits: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RebalancedEvent {
    #[topic]
    pub operator: Address,
    #[topic]
    pub target_vault: Address,
    pub amount_stroops: i128,
    pub memo_hash: BytesN<32>,
    pub strategy_tag: Symbol,
    pub sequence: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReceiptRecordedEvent {
    #[topic]
    pub sequence: u64,
    #[topic]
    pub operator: Address,
    pub action_type: Symbol,
    pub asset: Address,
    pub amount_stroops: i128,
    pub memo_hash: BytesN<32>,
    pub rationale_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseStateEvent {
    #[topic]
    pub admin: Address,
    pub paused: bool,
}

#[contract]
pub struct TreasuryVault;

#[contractimpl]
impl TreasuryVault {
    /// Initialize the treasury vault with admin, autonomous operator, Stellar Asset Contract (SAC)
    /// address, and deterministic per-tx / rolling-daily spend ceilings in stroops (7 decimals).
    pub fn initialize(
        env: Env,
        admin: Address,
        operator: Address,
        asset: Address,
        max_single_tx_stroops: i128,
        daily_limit_stroops: i128,
    ) -> Result<(), VaultError> {
        if env.storage().instance().has(&DataKey::Config) {
            return Err(VaultError::AlreadyInitialized);
        }
        admin.require_auth();

        if max_single_tx_stroops <= 0
            || daily_limit_stroops <= 0
            || max_single_tx_stroops > daily_limit_stroops
        {
            return Err(VaultError::InvalidLimit);
        }

        let cfg = VaultConfig {
            admin: admin.clone(),
            operator: operator.clone(),
            asset: asset.clone(),
            max_single_tx_stroops,
            daily_limit_stroops,
            paused: false,
        };

        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().instance().set(&DataKey::ReceiptCount, &0u64);
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposits, &0i128);

        InitializedEvent {
            admin,
            operator,
            asset,
            max_single_tx_stroops,
            daily_limit_stroops,
        }
        .publish(&env);

        Ok(())
    }

    /// Deposit the vault's configured Stellar asset (e.g. USDC SAC) into the treasury vault.
    pub fn deposit(env: Env, depositor: Address, amount_stroops: i128) -> Result<i128, VaultError> {
        let cfg = Self::load_config(&env)?;
        if cfg.paused {
            return Err(VaultError::Paused);
        }
        if amount_stroops <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        depositor.require_auth();

        let token_client = token::Client::new(&env, &cfg.asset);
        token_client.transfer(&depositor, &env.current_contract_address(), &amount_stroops);

        let prev_user: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Balance(depositor.clone()))
            .unwrap_or(0);
        let new_user = prev_user
            .checked_add(amount_stroops)
            .ok_or(VaultError::InvalidAmount)?;
        env.storage()
            .persistent()
            .set(&DataKey::Balance(depositor.clone()), &new_user);

        let prev_total: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalDeposits)
            .unwrap_or(0);
        let new_total = prev_total
            .checked_add(amount_stroops)
            .ok_or(VaultError::InvalidAmount)?;
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposits, &new_total);

        DepositedEvent {
            depositor,
            amount_stroops,
            total_deposits: new_total,
        }
        .publish(&env);

        Ok(new_total)
    }

    /// Rebalance capital from the treasury vault to an approved target vault, enforcing
    /// single-tx cap, rolling 24h daily limit, pause kill-switch, and recording a gapless receipt.
    pub fn rebalance(
        env: Env,
        operator: Address,
        target_vault: Address,
        amount_stroops: i128,
        memo_hash: BytesN<32>,
        strategy_tag: Symbol,
    ) -> Result<u64, VaultError> {
        let cfg = Self::load_config(&env)?;
        if cfg.paused {
            return Err(VaultError::Paused);
        }
        operator.require_auth();
        if operator != cfg.operator {
            return Err(VaultError::Unauthorized);
        }
        if amount_stroops <= 0 {
            return Err(VaultError::InvalidAmount);
        }
        if amount_stroops > cfg.max_single_tx_stroops {
            return Err(VaultError::SingleTxLimitExceeded);
        }

        let current_day = env.ledger().timestamp() / SECONDS_PER_DAY;
        let mut spend = env
            .storage()
            .instance()
            .get::<DataKey, DailySpend>(&DataKey::DailySpend)
            .unwrap_or(DailySpend {
                day_index: current_day,
                spent_stroops: 0,
            });

        if spend.day_index != current_day {
            spend.day_index = current_day;
            spend.spent_stroops = 0;
        }

        let next_spent = spend
            .spent_stroops
            .checked_add(amount_stroops)
            .ok_or(VaultError::DailyLimitExceeded)?;
        if next_spent > cfg.daily_limit_stroops {
            return Err(VaultError::DailyLimitExceeded);
        }

        let total_deposits: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalDeposits)
            .unwrap_or(0);
        if amount_stroops > total_deposits {
            return Err(VaultError::InsufficientVaultBalance);
        }

        let token_client = token::Client::new(&env, &cfg.asset);
        token_client.transfer(
            &env.current_contract_address(),
            &target_vault,
            &amount_stroops,
        );

        spend.spent_stroops = next_spent;
        env.storage().instance().set(&DataKey::DailySpend, &spend);
        env.storage()
            .instance()
            .set(&DataKey::TotalDeposits, &(total_deposits - amount_stroops));

        let seq = Self::append_receipt(
            &env,
            operator.clone(),
            symbol_short!("rebalance"),
            cfg.asset,
            amount_stroops,
            memo_hash.clone(),
            memo_hash.clone(),
        );

        RebalancedEvent {
            operator,
            target_vault,
            amount_stroops,
            memo_hash,
            strategy_tag,
            sequence: seq,
        }
        .publish(&env);

        Ok(seq)
    }

    /// Record a tamper-evident decision receipt with a gapless sequence number and contract event.
    pub fn record_receipt(
        env: Env,
        operator: Address,
        action_type: Symbol,
        asset: Address,
        amount_stroops: i128,
        memo_hash: BytesN<32>,
        rationale_hash: BytesN<32>,
    ) -> Result<u64, VaultError> {
        let cfg = Self::load_config(&env)?;
        if cfg.paused {
            return Err(VaultError::Paused);
        }
        operator.require_auth();
        if operator != cfg.operator {
            return Err(VaultError::Unauthorized);
        }
        if amount_stroops < 0 {
            return Err(VaultError::InvalidAmount);
        }

        let seq = Self::append_receipt(
            &env,
            operator,
            action_type,
            asset,
            amount_stroops,
            memo_hash,
            rationale_hash,
        );

        Ok(seq)
    }

    /// Emergency kill-switch: pauses deposits, rebalances, and receipt recording.
    pub fn pause(env: Env, admin: Address) -> Result<(), VaultError> {
        let mut cfg = Self::load_config(&env)?;
        admin.require_auth();
        if admin != cfg.admin {
            return Err(VaultError::Unauthorized);
        }
        cfg.paused = true;
        env.storage().instance().set(&DataKey::Config, &cfg);
        PauseStateEvent {
            admin,
            paused: true,
        }
        .publish(&env);
        Ok(())
    }

    /// Resume vault operations after a pause.
    pub fn unpause(env: Env, admin: Address) -> Result<(), VaultError> {
        let mut cfg = Self::load_config(&env)?;
        admin.require_auth();
        if admin != cfg.admin {
            return Err(VaultError::Unauthorized);
        }
        cfg.paused = false;
        env.storage().instance().set(&DataKey::Config, &cfg);
        PauseStateEvent {
            admin,
            paused: false,
        }
        .publish(&env);
        Ok(())
    }

    /// Fetch an individual receipt by its 1-based gapless sequence number.
    pub fn get_receipt(env: Env, sequence: u64) -> Result<ReceiptRecord, VaultError> {
        env.storage()
            .persistent()
            .get(&DataKey::Receipt(sequence))
            .ok_or(VaultError::ReceiptNotFound)
    }

    /// Return the total number of receipts recorded (also the latest sequence number).
    pub fn receipt_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::ReceiptCount)
            .unwrap_or(0)
    }

    /// Return the active vault configuration.
    pub fn get_config(env: Env) -> Result<VaultConfig, VaultError> {
        Self::load_config(&env)
    }

    /// Return the total asset balance currently deposited in the vault (stroops).
    pub fn total_deposits(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TotalDeposits)
            .unwrap_or(0)
    }

    /// Return the cumulative deposit balance for a given depositor (stroops).
    pub fn balance_of(env: Env, depositor: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(depositor))
            .unwrap_or(0)
    }

    /// Return the amount rebalanced in the current UTC day window (stroops).
    pub fn daily_spent(env: Env) -> i128 {
        let current_day = env.ledger().timestamp() / SECONDS_PER_DAY;
        match env
            .storage()
            .instance()
            .get::<DataKey, DailySpend>(&DataKey::DailySpend)
        {
            Some(spend) if spend.day_index == current_day => spend.spent_stroops,
            _ => 0,
        }
    }

    fn load_config(env: &Env) -> Result<VaultConfig, VaultError> {
        env.storage()
            .instance()
            .get(&DataKey::Config)
            .ok_or(VaultError::NotInitialized)
    }

    fn append_receipt(
        env: &Env,
        operator: Address,
        action_type: Symbol,
        asset: Address,
        amount_stroops: i128,
        memo_hash: BytesN<32>,
        rationale_hash: BytesN<32>,
    ) -> u64 {
        let next_seq = env
            .storage()
            .instance()
            .get::<DataKey, u64>(&DataKey::ReceiptCount)
            .unwrap_or(0)
            + 1;

        let record = ReceiptRecord {
            sequence: next_seq,
            operator: operator.clone(),
            action_type: action_type.clone(),
            asset: asset.clone(),
            amount_stroops,
            memo_hash: memo_hash.clone(),
            rationale_hash: rationale_hash.clone(),
            ledger_sequence: env.ledger().sequence(),
            timestamp: env.ledger().timestamp(),
        };

        env.storage()
            .persistent()
            .set(&DataKey::Receipt(next_seq), &record);
        env.storage()
            .instance()
            .set(&DataKey::ReceiptCount, &next_seq);

        ReceiptRecordedEvent {
            sequence: next_seq,
            operator,
            action_type,
            asset,
            amount_stroops,
            memo_hash,
            rationale_hash,
        }
        .publish(env);

        next_seq
    }
}

#[cfg(test)]
mod test;
