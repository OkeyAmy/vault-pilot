#![cfg(test)]

use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, BytesN, Env,
};

fn setup_vault<'a>() -> (
    Env,
    TreasuryVaultClient<'a>,
    Address, // admin
    Address, // operator
    Address, // depositor
    Address, // target_vault
    Address, // asset_id
    StellarAssetClient<'a>,
    TokenClient<'a>,
) {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| {
        li.timestamp = 1_750_000_000;
        li.sequence_number = 100;
    });

    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let depositor = Address::generate(&env);
    let target_vault = Address::generate(&env);

    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let asset_id = sac.address();
    let asset_admin = StellarAssetClient::new(&env, &asset_id);
    let token = TokenClient::new(&env, &asset_id);

    // Mint 100,000 USDC (7 decimals = 10_000_000 stroops per USDC) to depositor
    asset_admin.mint(&depositor, &1_000_000_000_000i128);

    let contract_id = env.register(TreasuryVault, ());
    let client = TreasuryVaultClient::new(&env, &contract_id);

    // max single tx = 10,000 USDC; daily limit = 25,000 USDC
    client.initialize(
        &admin,
        &operator,
        &asset_id,
        &100_000_000_000i128,
        &250_000_000_000i128,
    );

    (
        env,
        client,
        admin,
        operator,
        depositor,
        target_vault,
        asset_id,
        asset_admin,
        token,
    )
}

#[test]
fn test_initialize_and_get_config() {
    let (_, client, admin, operator, _, _, asset_id, _, _) = setup_vault();
    let cfg = client.get_config();
    assert_eq!(cfg.admin, admin);
    assert_eq!(cfg.operator, operator);
    assert_eq!(cfg.asset, asset_id);
    assert_eq!(cfg.max_single_tx_stroops, 100_000_000_000);
    assert_eq!(cfg.daily_limit_stroops, 250_000_000_000);
    assert!(!cfg.paused);
    assert_eq!(client.receipt_count(), 0);
}

#[test]
fn test_double_initialize_fails() {
    let (_, client, admin, operator, _, _, asset_id, _, _) = setup_vault();
    let res = client.try_initialize(&admin, &operator, &asset_id, &100, &1000);
    assert_eq!(res, Err(Ok(VaultError::AlreadyInitialized)));
}

#[test]
fn test_invalid_limits_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(TreasuryVault, ());
    let client = TreasuryVaultClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let asset = Address::generate(&env);

    // single tx > daily limit
    let res = client.try_initialize(&admin, &operator, &asset, &500, &100);
    assert_eq!(res, Err(Ok(VaultError::InvalidLimit)));

    // zero limit
    let res = client.try_initialize(&admin, &operator, &asset, &0, &100);
    assert_eq!(res, Err(Ok(VaultError::InvalidLimit)));
}

#[test]
fn test_deposit_updates_balances() {
    let (_, client, _, _, depositor, _, _, _, token) = setup_vault();

    let total = client.deposit(&depositor, &500_000_000_000i128);
    assert_eq!(total, 500_000_000_000);
    assert_eq!(client.total_deposits(), 500_000_000_000);
    assert_eq!(client.balance_of(&depositor), 500_000_000_000);
    assert_eq!(token.balance(&client.address), 500_000_000_000);
    assert_eq!(token.balance(&depositor), 500_000_000_000);
}

#[test]
fn test_rebalance_enforces_single_tx_and_rolling_daily_limits() {
    let (env, client, _, operator, depositor, target_vault, _, _, token) = setup_vault();
    client.deposit(&depositor, &500_000_000_000i128);

    let memo = BytesN::from_array(&env, &[0xAB; 32]);

    // Exceeds single tx limit (10,000 USDC)
    let res = client.try_rebalance(
        &operator,
        &target_vault,
        &100_000_000_001i128,
        &memo,
        &symbol_short!("benji"),
    );
    assert_eq!(res, Err(Ok(VaultError::SingleTxLimitExceeded)));

    // Two valid 10,000 USDC rebalances succeed (total 20,000 <= 25,000 daily)
    let seq1 = client.rebalance(
        &operator,
        &target_vault,
        &100_000_000_000i128,
        &memo,
        &symbol_short!("benji"),
    );
    assert_eq!(seq1, 1);

    let seq2 = client.rebalance(
        &operator,
        &target_vault,
        &100_000_000_000i128,
        &memo,
        &symbol_short!("usdy"),
    );
    assert_eq!(seq2, 2);
    assert_eq!(client.daily_spent(), 200_000_000_000);
    assert_eq!(token.balance(&target_vault), 200_000_000_000);

    // Third 6,000 USDC rebalance breaches 25,000 daily limit
    let res = client.try_rebalance(
        &operator,
        &target_vault,
        &60_000_000_000i128,
        &memo,
        &symbol_short!("usdy"),
    );
    assert_eq!(res, Err(Ok(VaultError::DailyLimitExceeded)));

    // Advance ledger timestamp by 1 full day -> daily limit resets
    env.ledger().with_mut(|li| {
        li.timestamp += SECONDS_PER_DAY;
        li.sequence_number += 17_280;
    });
    assert_eq!(client.daily_spent(), 0);

    let seq3 = client.rebalance(
        &operator,
        &target_vault,
        &60_000_000_000i128,
        &memo,
        &symbol_short!("usdy"),
    );
    assert_eq!(seq3, 3);
    assert_eq!(client.daily_spent(), 60_000_000_000);
    assert_eq!(client.receipt_count(), 3);
}

#[test]
fn test_rebalance_rejects_unauthorized_operator() {
    let (env, client, _, _, depositor, target_vault, _, _, _) = setup_vault();
    client.deposit(&depositor, &50_000_000_000i128);
    let attacker = Address::generate(&env);
    let memo = BytesN::from_array(&env, &[0x11; 32]);

    let res = client.try_rebalance(
        &attacker,
        &target_vault,
        &10_000_000_000i128,
        &memo,
        &symbol_short!("benji"),
    );
    assert_eq!(res, Err(Ok(VaultError::Unauthorized)));
}

#[test]
fn test_pause_and_unpause_kill_switch() {
    let (env, client, admin, operator, depositor, target_vault, asset_id, _, _) = setup_vault();
    client.deposit(&depositor, &50_000_000_000i128);

    // Non-admin cannot pause
    let res = client.try_pause(&operator);
    assert_eq!(res, Err(Ok(VaultError::Unauthorized)));

    // Admin pauses vault
    client.pause(&admin);
    assert!(client.get_config().paused);

    let memo = BytesN::from_array(&env, &[0x22; 32]);
    let rationale = BytesN::from_array(&env, &[0x33; 32]);

    assert_eq!(
        client.try_deposit(&depositor, &10_000_000i128),
        Err(Ok(VaultError::Paused))
    );
    assert_eq!(
        client.try_rebalance(
            &operator,
            &target_vault,
            &10_000_000i128,
            &memo,
            &symbol_short!("benji")
        ),
        Err(Ok(VaultError::Paused))
    );
    assert_eq!(
        client.try_record_receipt(
            &operator,
            &symbol_short!("hold"),
            &asset_id,
            &0,
            &memo,
            &rationale
        ),
        Err(Ok(VaultError::Paused))
    );

    // Admin unpauses -> operations resume
    client.unpause(&admin);
    assert!(!client.get_config().paused);

    let seq = client.record_receipt(
        &operator,
        &symbol_short!("hold"),
        &asset_id,
        &0,
        &memo,
        &rationale,
    );
    assert_eq!(seq, 1);
}

#[test]
fn test_record_receipt_gapless_sequence_and_lookup() {
    let (env, client, _, operator, _, _, asset_id, _, _) = setup_vault();

    let memo1 = BytesN::from_array(&env, &[0x01; 32]);
    let rat1 = BytesN::from_array(&env, &[0xA1; 32]);
    let seq1 = client.record_receipt(
        &operator,
        &symbol_short!("epoch"),
        &asset_id,
        &0,
        &memo1,
        &rat1,
    );
    assert_eq!(seq1, 1);

    let memo2 = BytesN::from_array(&env, &[0x02; 32]);
    let rat2 = BytesN::from_array(&env, &[0xA2; 32]);
    let seq2 = client.record_receipt(
        &operator,
        &symbol_short!("rebalance"),
        &asset_id,
        &25_000_000_000i128,
        &memo2,
        &rat2,
    );
    assert_eq!(seq2, 2);
    assert_eq!(client.receipt_count(), 2);

    let r1 = client.get_receipt(&1);
    assert_eq!(r1.sequence, 1);
    assert_eq!(r1.action_type, symbol_short!("epoch"));
    assert_eq!(r1.memo_hash, memo1);
    assert_eq!(r1.rationale_hash, rat1);
    assert_eq!(r1.ledger_sequence, 100);
    assert_eq!(r1.timestamp, 1_750_000_000);

    let r2 = client.get_receipt(&2);
    assert_eq!(r2.sequence, 2);
    assert_eq!(r2.amount_stroops, 25_000_000_000);
    assert_eq!(r2.memo_hash, memo2);

    // Non-existent sequence returns ReceiptNotFound
    assert_eq!(client.try_get_receipt(&99), Err(Ok(VaultError::ReceiptNotFound)));
}
