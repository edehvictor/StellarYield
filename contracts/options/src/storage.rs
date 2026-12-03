use soroban_sdk::{contracttype, Address, BytesN, Env};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Admin,
    Oracle,
    /// SHA-256 of the network passphrase this options state is bound to.
    NetworkId,
    OptionCounter,
    Option(u32),
    StorageVersion,
    /// Maximum accepted age, in seconds, of an oracle observation used by `mint`.
    OracleMaxAge,
    /// Collateral already paid out by partial exercises of an option. Kept apart
    /// from `OptionData` so existing stored records keep decoding unchanged.
    ExercisedAmount(u32),
    /// Monotonic settlement sequence used for optimistic concurrency checks.
    SettlementSequence(u32),
    /// Temporary guard preventing a token callback from re-entering settlement.
    SettlementLock(u32),
    /// Whether an option has been cancelled by its minter.
    Cancelled(u32),
    /// Withdrawable collateral an owner holds in the contract, per (owner, asset).
    FreeCollateral(Address, Address),
    /// Collateral locked behind open option positions, per (owner, asset).
    ReservedCollateral(Address, Address),
    /// Ordered list of writer position ids for an option, used to assign exercises
    /// deterministically across multiple writers.
    WriterPositions(u32),
    /// Collateral remaining in a specific writer position for an option.
    PositionCollateral(u32, u32),
    /// Marks a domain-separated settlement operation identity as consumed.
    Operation(BytesN<32>),
}

/// The current options storage context version. Legacy versions keep positions
/// under the same `Option(id)` keys and are upgraded without rewriting records.
pub const CURRENT_STORAGE_VERSION: u32 = 2;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OptionType {
    Call,
    Put,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OptionData {
    pub minter: Address,
    pub option_type: OptionType,
    pub underlying_asset: Address,
    pub quote_asset: Address,
    pub strike_price: i128,   // Scaled by 1e7
    pub opening_time: u64,    // Unix timestamp — earliest ledger at which exercise is permitted
    pub expiration_time: u64, // Unix timestamp — latest ledger at which exercise is permitted
    pub collateral_amount: i128,
    pub exercised: bool,
    pub expired: bool,
}

use storage_helpers::{extend_instance_ttl_default, extend_persistent_ttl_default};

pub fn has_admin(e: &Env) -> bool {
    let has = e.storage().instance().has(&DataKey::Admin);
    if has {
        extend_instance_ttl_default(e);
    }
    has
}

#[allow(dead_code)]
pub fn read_admin(e: &Env) -> Address {
    extend_instance_ttl_default(e);
    e.storage().instance().get(&DataKey::Admin).unwrap()
}

pub fn write_admin(e: &Env, id: &Address) {
    e.storage().instance().set(&DataKey::Admin, id);
    extend_instance_ttl_default(e);
}

#[allow(dead_code)]
pub fn read_oracle(e: &Env) -> Address {
    extend_instance_ttl_default(e);
    e.storage().instance().get(&DataKey::Oracle).unwrap()
}

pub fn write_oracle(e: &Env, id: &Address) {
    e.storage().instance().set(&DataKey::Oracle, id);
    extend_instance_ttl_default(e);
}

pub fn read_option_counter(e: &Env) -> u32 {
    extend_instance_ttl_default(e);
    e.storage()
        .instance()
        .get(&DataKey::OptionCounter)
        .unwrap_or(0)
}

pub fn write_option_counter(e: &Env, counter: u32) {
    e.storage()
        .instance()
        .set(&DataKey::OptionCounter, &counter);
    extend_instance_ttl_default(e);
}

pub fn read_storage_version(e: &Env) -> u32 {
    extend_instance_ttl_default(e);
    e.storage()
        .instance()
        .get(&DataKey::StorageVersion)
        .unwrap_or(0)
}

pub fn write_storage_version(e: &Env, version: u32) {
    e.storage()
        .instance()
        .set(&DataKey::StorageVersion, &version);
    extend_instance_ttl_default(e);
}

pub fn read_network_id(e: &Env) -> Option<soroban_sdk::BytesN<32>> {
    e.storage().instance().get(&DataKey::NetworkId)
}

pub fn write_network_id(e: &Env, network_id: &soroban_sdk::BytesN<32>) {
    e.storage().instance().set(&DataKey::NetworkId, network_id);
    extend_instance_ttl_default(e);
}

pub fn read_option(e: &Env, id: u32) -> OptionData {
    let key = DataKey::Option(id);
    extend_persistent_ttl_default(e, &key);
    e.storage().persistent().get(&key).unwrap()
}

pub fn write_option(e: &Env, id: u32, option: &OptionData) {
    let key = DataKey::Option(id);
    e.storage().persistent().set(&key, option);
    extend_persistent_ttl_default(e, &key);
}

pub fn read_free_collateral(e: &Env, owner: &Address, asset: &Address) -> i128 {
    let key = DataKey::FreeCollateral(owner.clone(), asset.clone());
    if e.storage().persistent().has(&key) {
        extend_persistent_ttl_default(e, &key);
    }
    e.storage().persistent().get(&key).unwrap_or(0)
}

pub fn write_free_collateral(e: &Env, owner: &Address, asset: &Address, amount: i128) {
    let key = DataKey::FreeCollateral(owner.clone(), asset.clone());
    e.storage().persistent().set(&key, &amount);
    extend_persistent_ttl_default(e, &key);
}

pub fn read_reserved_collateral(e: &Env, owner: &Address, asset: &Address) -> i128 {
    let key = DataKey::ReservedCollateral(owner.clone(), asset.clone());
    if e.storage().persistent().has(&key) {
        extend_persistent_ttl_default(e, &key);
    }
    e.storage().persistent().get(&key).unwrap_or(0)
}

pub fn write_reserved_collateral(e: &Env, owner: &Address, asset: &Address, amount: i128) {
    let key = DataKey::ReservedCollateral(owner.clone(), asset.clone());
    e.storage().persistent().set(&key, &amount);
    extend_persistent_ttl_default(e, &key);
}

pub fn read_exercised_amount(e: &Env, id: u32) -> i128 {
    let key = DataKey::ExercisedAmount(id);
    if e.storage().persistent().has(&key) {
        extend_persistent_ttl_default(e, &key);
    }
    e.storage().persistent().get(&key).unwrap_or(0)
}

pub fn write_exercised_amount(e: &Env, id: u32, amount: i128) {
    let key = DataKey::ExercisedAmount(id);
    e.storage().persistent().set(&key, &amount);
    extend_persistent_ttl_default(e, &key);
}

/// Legacy options without this key start at sequence one.
pub fn read_settlement_sequence(e: &Env, id: u32) -> u64 {
    let key = DataKey::SettlementSequence(id);
    if e.storage().persistent().has(&key) {
        extend_persistent_ttl_default(e, &key);
    }
    e.storage().persistent().get(&key).unwrap_or(1)
}

pub fn write_settlement_sequence(e: &Env, id: u32, sequence: u64) {
    let key = DataKey::SettlementSequence(id);
    e.storage().persistent().set(&key, &sequence);
    extend_persistent_ttl_default(e, &key);
}

pub fn release_reserved(e: &Env, owner: &Address, asset: &Address, amount: i128) {
    let reserved = read_reserved_collateral(e, owner, asset);
    write_reserved_collateral(e, owner, asset, reserved.saturating_sub(amount));
}

pub fn read_cancelled(e: &Env, id: u32) -> bool {
    let key = DataKey::Cancelled(id);
    if e.storage().persistent().has(&key) {
        extend_persistent_ttl_default(e, &key);
    }
    e.storage().persistent().get(&key).unwrap_or(false)
}

pub fn write_cancelled(e: &Env, id: u32) {
    let key = DataKey::Cancelled(id);
    e.storage().persistent().set(&key, &true);
    extend_persistent_ttl_default(e, &key);
}

/// Read the ordered list of writer position ids attached to an option.
#[allow(dead_code)]
pub fn read_writer_positions(e: &Env, id: u32) -> soroban_sdk::Vec<u32> {
    let key = DataKey::WriterPositions(id);
    if e.storage().persistent().has(&key) {
        extend_persistent_ttl_default(e, &key);
    }
    e.storage()
        .persistent()
        .get(&key)
        .unwrap_or(soroban_sdk::Vec::new(e))
}

#[allow(dead_code)]
pub fn write_writer_positions(e: &Env, id: u32, positions: &soroban_sdk::Vec<u32>) {
    let key = DataKey::WriterPositions(id);
    e.storage().persistent().set(&key, positions);
    extend_persistent_ttl_default(e, &key);
}

/// Read the collateral remaining in a specific writer position for an option.
#[allow(dead_code)]
pub fn read_position_collateral(e: &Env, option_id: u32, position_id: u32) -> i128 {
    let key = DataKey::PositionCollateral(option_id, position_id);
    if e.storage().persistent().has(&key) {
        extend_persistent_ttl_default(e, &key);
    }
    e.storage().persistent().get(&key).unwrap_or(0)
}

#[allow(dead_code)]
pub fn write_position_collateral(e: &Env, option_id: u32, position_id: u32, amount: i128) {
    let key = DataKey::PositionCollateral(option_id, position_id);
    e.storage().persistent().set(&key, &amount);
    extend_persistent_ttl_default(e, &key);
}

/// `None` means the oracle guard is not enabled and `mint` does not consult the oracle.
pub fn read_oracle_max_age(e: &Env) -> Option<u64> {
    extend_instance_ttl_default(e);
    e.storage().instance().get(&DataKey::OracleMaxAge)
}

pub fn write_oracle_max_age(e: &Env, max_age: u64) {
    e.storage().instance().set(&DataKey::OracleMaxAge, &max_age);
    extend_instance_ttl_default(e);
}

pub fn clear_oracle_max_age(e: &Env) {
    e.storage().instance().remove(&DataKey::OracleMaxAge);
    extend_instance_ttl_default(e);
}

pub fn has_operation(e: &Env, key: &BytesN<32>) -> bool {
    let storage_key = DataKey::Operation(key.clone());
    let has = e.storage().persistent().has(&storage_key);
    if has {
        e.storage().persistent().extend_ttl(
            &storage_key,
            crate::OPERATION_TTL_THRESHOLD,
            crate::OPERATION_TTL_EXTEND_TO,
        );
    }
    has
}

pub fn write_operation(e: &Env, key: &BytesN<32>) {
    let storage_key = DataKey::Operation(key.clone());
    e.storage().persistent().set(&storage_key, &true);
    e.storage().persistent().extend_ttl(
        &storage_key,
        crate::OPERATION_TTL_THRESHOLD,
        crate::OPERATION_TTL_EXTEND_TO,
    );
}
