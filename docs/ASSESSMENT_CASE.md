# Design decisions

This document explains the decisions I made while building the project and the trade-offs I
accepted for the assessment.

## Scope

I limited the implementation to Sepolia and one ERC-20 token. The backend handles three
main operations:

- receiving deposits into user-specific addresses
- paying tokens out from the treasury
- sweeping tokens from deposit addresses back to the treasury

I used TypeScript and Express for the API, viem for blockchain calls, Prisma for persistence
and Hardhat for the contract tests. SQLite keeps the project easy to run locally, although I
would use PostgreSQL for a deployed production service.

## Internal balances

I did not use the wallet's on-chain balance as the user's application balance. A custodial
system needs to know whether funds are confirmed, held for a payout or already spent even
when the related blockchain transaction is still pending.

The database therefore stores an available balance, a pending balance and ledger entries.
The balance gives the current value while the ledger records why it changed. Both are
updated in the same Prisma transaction.

This also keeps sweeps separate from user accounting. Moving tokens from a deposit wallet
to the treasury is an operational transfer, so it should not credit or debit the user again.

## Deposit addresses and keys

User deposit addresses are derived from an HD mnemonic using this path:

```text
m/44'/60'/0'/0/index
```

Index `0` is reserved for the treasury fallback account. User addresses start from index
`1`. The database stores the derivation index and public address, but it does not store the
private key or mnemonic.

This is suitable for a test project because the wallets can be recovered from one seed. It
is not how I would keep production signing keys. For production I would move treasury
signing to KMS or an HSM and put stricter controls around deposit-wallet signing.

## Deposits

The deposit sync reads MockUSDC `Transfer` events sent to known deposit addresses. It scans
only up to the configured confirmation depth so a newly mined transaction is not credited
immediately.

Every deposit uses this identifier:

```text
deposit:<transactionHash>:<logIndex>
```

That identifier is unique in the ledger. If the same block range is scanned again, the
existing deposit is found and the user is not credited twice. The last scanned block is
stored in `ChainCursor`, allowing the scanner to continue after a restart.

I also store the deposit block number and block hash. During a reorg check, the saved hash
is compared with the current canonical block hash. If they differ, the deposit credit is
reversed with another ledger entry and the cursor is moved back so the affected blocks can
be scanned again.

## Payouts

Payouts use a hold-before-send flow:

1. Validate the recipient and amount.
2. Check the user's available balance.
3. Check the treasury token balance and reserved liquidity.
4. Move the amount from available to pending.
5. Broadcast the treasury transfer.
6. Confirm the transaction and clear the pending amount.

If broadcasting fails before the node accepts the transaction, the send is retried with the
same reserved nonce. After the configured attempts are exhausted, the payout is marked as
failed and the held amount is returned to the user's available balance.

Once a transaction hash exists, an unknown confirmation result does not release the hold.
The hash, nonce and broadcast time remain in the database. Reconciliation checks the receipt
and either confirms the payout, refunds a reverted transaction or marks an old transaction
as stuck. A stuck transaction can still become confirmed when a later pass finds its receipt.

The liquidity check accounts for payouts that are already in progress. Without that
reservation, two requests could both pass a treasury balance check and then try to spend
the same tokens. Treasury broadcasts also pass through one queue to prevent concurrent
transactions from using the same nonce.

## Sweeps

The sweep operation checks the token balance and native gas balance of each deposit wallet.
Balances below `SWEEP_MIN_TOKEN_UNITS` are skipped. If the wallet does not have the required
native balance, the sweep is recorded as failed with `INSUFFICIENT_GAS` instead of sending a
transaction that is expected to fail.

A production version would need a gas funding process, batched gas top-ups or a custody
provider that handles sweeps. For this implementation I chose to expose the missing-gas
condition clearly.

The database and blockchain cannot be updated in one ACID transaction. I use a small saga:
create the pending sweep, broadcast, persist the hash and nonce, then settle it from the
receipt. A failed sweep has no confirmed ledger entry, while an unknown broadcast remains
available to the reconciliation worker.

## Separation between the service and infrastructure

`MoneyMovementService` depends on two interfaces:

- `MoneyMovementRepository` for database operations
- `BlockchainAdapter` for chain operations

Prisma implements the repository and viem implements the blockchain adapter. This lets the
business logic work without importing either library directly. It also lets the reorg tests
use a controlled blockchain implementation without needing to force a real network reorg.

The sweep decision is kept behind `SweepStrategy`, while payout and sweep status changes
are checked by `TransactionStateMachine`. I used these boundaries where they keep a rule
isolated; I did not add separate abstractions for every class.

## Background jobs

Deposit sync, payouts, sweeps, reorg checks and transaction reconciliation can be added to a persisted job queue. Jobs
record their status, attempts, next run time and last error. Failed jobs use retry backoff.

The worker currently runs inside the API process. This is convenient for the assessment,
but a production deployment should run separate worker instances with database-level job
locking or a managed queue.

## Authentication and operational routes

Normal API routes can be protected with `API_KEY`, while deployment, minting and monitoring
routes use `ADMIN_API_KEY`. There is also an in-memory rate limiter.

The operations dashboard uses the same protected admin routes. It can select or deploy a
MockUSDC contract, mint test tokens and display current contract state. MockUSDC deliberately
allows unrestricted minting because it is a testnet contract.

## Tests

The integration tests deploy MockUSDC with Hardhat Ignition and exercise the HTTP API
against real contract calls and event logs. The tests cover:

- creating deposit addresses
- crediting confirmed deposits
- successful payouts and sweeps
- insufficient user balances
- missing sweep gas
- concurrent treasury payouts
- treasury liquidity reservations
- duplicate deposit reprocessing
- bounded transaction send retries
- stuck transaction reconciliation
- failed sweep settlement
- deposit rollback after a multi-block reorg

I used a controlled chain implementation only for the reorg test because producing a stable
multi-block reorg in an integration test would make the test unnecessarily fragile.

## Limitations

The current implementation still has boundaries I would address before production:

- replace SQLite with PostgreSQL and migrations
- use KMS/HSM-backed treasury signing
- move the worker out of the API process
- use Redis or another shared rate-limit store
- add request idempotency keys to payouts
- add user-level authentication and authorization
- run deposit scanning continuously
- add monitoring, alerts and recovery tools
- add compliance checks around payouts
- define a gas-funding process for deposit wallets

These were left out to keep the assessment focused on the deposit, payout and sweep
lifecycle.
