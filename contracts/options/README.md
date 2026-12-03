# Options Contract

## Purpose

`options` supports minting, exercising, and expiring collateralized call/put options with on-chain settlement.

## Public API

- `initialize(admin, oracle)`
- `mint(minter, option_type, underlying_asset, quote_asset, strike_price, opening_time, expiration_time, collateral_amount)`
- `exercise(exerciser, option_id, expected_config_fingerprint, operation_id)` exercises all remaining collateral
- `exercise_partial(exerciser, option_id, amount, expected_config_fingerprint, operation_id)` exercises part of the collateral
- `is_operation_consumed(exerciser, kind, option_id, operation_id)` checks whether a settlement operation identity was already consumed
- `get_config_snapshot()` / `get_config_fingerprint()` expose the configuration settlement is validated against
- `cancel_with_sequence(minter, option_id, expected_sequence)` checks the sequence; `cancel` remains a compatibility wrapper
- `expire_with_sequence(option_id, expected_sequence)` checks the sequence; `expire` remains a compatibility wrapper
- `deposit(owner, asset, amount)` / `withdraw(owner, asset, amount)`
- `get_free_collateral(owner, asset)` / `get_reserved_collateral(owner, asset)`
- `get_premium(spot, strike, time_to_expiry_years, iv)`
- `set_oracle_max_age(max_age)` / `clear_oracle_max_age()` / `get_oracle_max_age()` (oracle guard, admin only to change)

## Events

Position lifecycle events are versioned. Each event uses the topics
`(kind, option_id, schema_version)` and an `OptionLifecycleEvent` payload
containing the position id, option type, minter, actor, underlying and quote
assets, collateral asset, strike, exercise window, collateral amount, amount
moved by this transition, cumulative exercised amount, remaining collateral,
and ledger timestamp.

- `create` — position minted and collateral escrowed
- `fill` — partial exercise consumed part of the remaining collateral
- `exercise` — position fully exercised
- `expire` — unexercised collateral returned after expiry
- `cancel` — unexercised collateral returned to the minter

Successful settlement calls also publish an `op` event with topics `(op,)` and
the payload `(exerciser, kind, option_id, operation_id)` to allow clients to
correlate submissions with on-chain execution.

`deposit` and `withdraw` continue to emit their existing collateral events.

Admin configuration changes (`migrate`, `set_oracle_max_age`,
`clear_oracle_max_age`) publish a `config` event with topics `(config,)` and
the payload `(admin, new_fingerprint)`, so clients can invalidate a cached
fingerprint immediately.

## Errors

`OptionsError` covers initialization, authorization, invalid option state,
expiry windows, amount/price validation, `StaleConfig` (21), and
`DuplicateOperation` (22) for retry-safe deduplication.

## Operation Identity and Safe Retries

Settlement calls (`exercise` and `exercise_partial`) require an `operation_id: BytesN<32>`
supplied by the caller.

```
operation_key = SHA-256(
    "stellaryield_options_op_v1" ||
    XDR(current_contract_address, exerciser, kind, option_id, operation_id)
)
```

The domain separator and preimage binding ensure:
- An id consumed for one **exerciser** never blocks another exerciser;
- An id consumed for one **operation kind** (`exercise` vs `partial`) is independent;
- An id consumed on one **option** is free on another option;
- An id cannot be replayed against a different deployment of this contract.

### Safe Retry Semantics

1. The configuration snapshot and operation identity are validated before any collateral moves or state is altered.
2. If the `operation_id` has already been consumed by a successful settlement, the call fails immediately with `DuplicateOperation` (22) without modifying balances, reserves, or position state.
3. If validation fails (e.g., `StaleConfig`, `TooEarly`, `ExceedsCollateral`), the transaction reverts cleanly. The `operation_id` is **not** consumed, permitting a safe retry with the same id once conditions are satisfied.
4. The operation receipt is recorded in persistent storage only after all checks pass and collateral is transferred.
5. Receipts are kept alive with an explicit TTL (`OPERATION_TTL_THRESHOLD = 17_280`, `OPERATION_TTL_EXTEND_TO = 518_400`, ~30 days) to protect against delayed network replays.
6. Clients can call `is_operation_consumed(exerciser, kind, option_id, operation_id)` to check whether a submission landed before initiating a retry.

`SettlementStage` (enum, 8 variants) and `SettlementDiagnostic` (struct:
option_id, stage, error_code, remediation) support privacy-safe failure
diagnostics — see [Settlement Diagnostics](#settlement-diagnostics).

## Configuration Fingerprint

Settlement executes under the contract configuration the caller observed.
`get_config_snapshot()` returns the deployment context and admin-controlled
configuration settlement depends on — `network_id`, `contract`,
`storage_version`, `admin`, `oracle` and `oracle_max_age` — and
`get_config_fingerprint()` returns its domain-separated SHA-256 fingerprint.
The fingerprint is a pure function of those values: it does not change when
options are minted, exercised, cancelled or expired, and it changes when the
network, deployment, layout version, or admin configuration changes.

Clients capture the fingerprint before preparing a settlement and pass it to
`exercise`, `exercise_partial`, `exercise_partial_checked`, and
`get_settlement_state`. The fingerprint is validated before position state is
read and before collateral moves. A network mismatch fails with `WrongNetwork`,
an unsupported layout fails with `WrongVersion`, and a stale caller snapshot
(for example after an admin config change or migration) fails with
`StaleConfig`. The state query is bound to the same fingerprint so its progress
cannot be confused with a different network or deployment. Rejected settlement
leaves balances, reserves, exercised amounts and the position record untouched.

New deployments record their network id and storage version at initialization.
An existing deployment without a network binding should be migrated by its
admin; migration pins it to the live network, advances the storage version,
and does not rewrite option records. It refuses to rebind an already bound
deployment to another network. `cancel` and `expire` also verify the stored
network and supported storage version before reading or changing option state.

## Collateral Accounting

`get_premium` uses fixed-point arithmetic scaled by `1e9`. Its nonnegative
monetary divisions round down, so fractional base units are never included in
the returned premium. At or after expiry, intrinsic value is the exact positive
difference between spot and strike (or zero). Exercise settlement transfers
the requested collateral amount in token base units without further rounding.

Collateral held by the contract is tracked per `(owner, asset)` in two buckets:

- **Free**: deposited via `deposit`, withdrawable at any time with `withdraw`.
- **Reserved**: locked behind open option positions. It cannot be withdrawn.

`mint` backs the position with the minter's free collateral first and pulls only
the shortfall from their wallet (so minting without a deposit works as before).
The full `collateral_amount` is then reserved. The reserve is released as the
collateral leaves the contract: by `exercise` / `exercise_partial` (the exercised
amount), by `cancel` (the unexercised amount while the option is active), and by
`expire` (whatever was not exercised). `withdraw` can only take
free collateral, so it fails with `InsufficientFreeCollateral` rather than
undercollateralize an open position.

Settlement uses optimistic concurrency. Callers read the sequence, include it
in `exercise_with_sequence`, `exercise_partial_with_sequence`,
`cancel_with_sequence`, or `expire_with_sequence`, and retry with the new
sequence after `ConcurrentModification`. The convenience `exercise`,
`exercise_partial`, `cancel`, and `expire` wrappers read the current sequence
inside the call. A per-option temporary lock also rejects re-entrant token
callbacks. Failed validation and failed token transfers leave option state and
balances unchanged by transaction rollback.

Positions minted before reserve tracking existed have no recorded reserve;
releasing their collateral saturates at zero. Their collateral was never in the
free bucket, so it was never withdrawable.

The minter can cancel an option through its expiration timestamp. Cancellation
returns only the collateral not already paid out by partial exercises and
releases the same amount from the reserved balance. After expiration, the
existing permissionless `expire` path handles the return.

## Boundary Handling

Settlement arithmetic is checked at zero, minimum, maximum and near-limit
values:

- The collateral still backing a position is computed with `checked_sub`. If a
  stored cumulative exercised amount exceeds the collateral, `exercise`,
  `exercise_partial`, `cancel` and `expire` fail with `MathOverflow` before any
  token transfer, reserve release or position update.
- The new cumulative exercised amount is computed with `checked_add` before the
  settlement transfer, so a near-`i128::MAX` total is rejected while the
  transaction is still side-effect free.
- `mint` computes the next `u32` option id with `checked_add` before escrowing
  collateral. At `u32::MAX` it fails with `MathOverflow`, consuming no funds and
  no id. A non-positive strike is rejected with `InvalidStrike` for the same
  reason.
- `get_premium` keeps its documented floor rounding; `i128::MIN`, zero and
  near-`i128::MAX` inputs are handled without wrapping.
- `get_option_collateral_health` is a view and cannot fail, so it clamps the
  remaining obligation to zero for inconsistent stored values instead of
  aborting.

Every rejection is atomic: balances, free and reserved collateral, exercised
amounts and position records remain unchanged, so a caller can refresh its
inputs or fingerprint and safely retry the same settlement.
## Settlement Safety

`exercise`, `exercise_partial`, `cancel`, and `expire` validate every input and
checked arithmetic result first, then commit state (exercised amount, reserve
release, `exercised`/`expired`/cancelled flags), and only then move tokens.
Soroban reverts a failed invocation as a whole, so if the token leg fails the
option, the reserve, and all balances are exactly as before the call and the
same call can simply be retried. Nothing is ever left half-settled.

Progress is persisted per option and readable with `get_settlement_state`, which
returns a `SettlementState { status, exercised_amount, remaining_amount }`.
`status` is one of `Open`, `PartiallyExercised`, `Exercised`, `Expired`, or
`Cancelled`.

A client that does not know whether a partial exercise landed (timeout, dropped
response) should not resubmit blindly: `exercise_partial` would pay out again.
Use `exercise_partial_checked(exerciser, option_id, amount, expected_exercised)`
with the `exercised_amount` observed before the first attempt. If that attempt
already landed, the retry fails with `SettlementStateChanged` and moves nothing;
read `get_settlement_state` with the current fingerprint and resume from the new
`exercised_amount`.
`exercise_partial_checked` also validates the configuration fingerprint exactly
like `exercise_partial`, and the state check runs after it. `exercise_partial`
and `exercise` keep their existing behavior.
Use `exercise_partial_checked(exerciser, option_id, amount, expected_exercised,
expected_sequence, expected_config_fingerprint)` with the progress and sequence
observed before the first attempt. If that attempt already landed, the retry
fails with `SettlementStateChanged` and moves nothing; read
`get_settlement_state` and resume from the new `exercised_amount`. The checked
call also validates the configuration fingerprint, as do the other exercise
entry points.

## Settlement Diagnostics

When a settlement call returns an error, `get_settlement_diagnostic(option_id,
error)` maps the error to the settlement stage that most likely failed and a
generic remediation path. The diagnostic is **privacy-safe**: it contains no
addresses, amounts, or asset identifiers — only the option id, the stage, the
numeric error code, and a short remediation string.

The `SettlementStage` enum identifies where in the pipeline the failure
occurred:

| Stage | Description | Typical errors |
|-------|-------------|----------------|
| `ConfigValidation` | Configuration fingerprint or oracle guard | `StaleConfig`, `NotInitialized`, `OracleObservationMissing` |
| `StatusCheck` | Cancelled / exercised / expired / authorization | `AlreadyExercised`, `AlreadyCancelled`, `Unauthorized` |
| `ConcurrencyCheck` | Settlement sequence or reentrancy guard | `ConcurrentModification`, `SettlementStateChanged`, `ReentrantSettlement` |
| `TimeWindowCheck` | Opening / expiration time window | `TooEarly`, `ExerciseWindowClosed`, `NotExpired` |
| `AmountValidation` | Amount, collateral, or arithmetic | `ZeroAmount`, `ExceedsCollateral`, `MathOverflow` |
| `StateCommit` | State commit before token transfer | `MathOverflow` (during sequence advance) |
| `Transfer` | Token transfer leg | (reverted by transaction rollback) |
| `Finalize` | Post-transfer finalization | (reverted by transaction rollback) |

Each error maps to a deterministic remediation string. For example,
`StaleConfig` produces `"Refresh fingerprint with get_config_fingerprint() and
retry"`, and `ConcurrentModification` produces `"Read get_settlement_sequence()
and retry with new value"`.

Because Soroban reverts all state changes on error, a failed settlement leaves
balances, reserves, and settlement progress exactly as they were. The caller
can call `get_settlement_diagnostic` to understand which stage failed and what
to do, then retry the same operation with corrected parameters.

## Oracle Freshness Guard

Once the admin calls `set_oracle_max_age(max_age)`, `mint` consults the oracle
configured in `initialize` before taking or reserving any collateral. The oracle
must expose `get_price(asset) -> Option<(price, observed_at)>`. An observation is
required for the underlying asset and, when it differs, the collateral asset
(the quote asset for puts). `mint` fails with:

- `OracleObservationMissing` if the oracle has no observation for the asset,
- `InvalidPrice` if the price is not positive or `observed_at` is zero or in the future,
- `StaleOracleObservation` if the observation is older than `max_age` seconds.

A rejected mint moves no funds and consumes no option id. Until the guard is
enabled (or after `clear_oracle_max_age`), `mint` does not call the oracle, so
existing deployments behave exactly as before.

## Storage Model

- Instance: admin, oracle, option counter, oracle guard max age, storage version.
- Persistent: option records by id, free and reserved collateral per `(owner, asset)`, and the amount already paid out by partial exercises per option.
- The configuration fingerprint is derived on demand from the instance
  configuration; nothing is stored for it, so it cannot go out of sync.

## Local Test

```bash
cd contracts
cargo test -p options
```

## Integration Notes

- Uses SAC token transfers for collateral and settlement legs.
- Oracle address is stored for pricing extensions.
