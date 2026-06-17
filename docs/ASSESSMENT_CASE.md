# Assessment Case: Why This Backend Is Designed This Way

This project is not a generic CRUD API. It is a small money-movement system where the hard parts are correctness, custody boundaries, failure handling, and auditability.

The design deliberately reflects the blockchain backend topics that usually come up in senior interviews: finality, wallet generation, key management, internal ledgers, testing, and operational risk.

## 1. Product Case

Nextrade needs a crypto-to-fiat backend that can safely support three core movements:

- Deposit: users need unique addresses where crypto can be received.
- Payout: users need withdrawals to external addresses.
- Sweep: funds should not remain idle in per-user deposit wallets.

The system chooses one chain and one asset for the MVP:

- Chain: EVM-compatible local Hardhat network.
- Asset: ERC-20 `MockUSDC`.
- Runtime backend: TypeScript Express service.
- Persistence: Prisma ORM with SQLite for local assessment, Postgres-ready model structure.

The goal is to show production-shaped thinking without overbuilding infrastructure that would distract from the core lifecycle.

## 2. Why an Internal Ledger Is Required

Blockchain state alone is not enough for a crypto-to-fiat platform.

Reasons:

- On-chain token balances do not represent user accounting state.
- Deposits need confirmation rules before becoming spendable.
- Payouts need holds so users cannot double-spend while transactions are being broadcast.
- Failed payouts must release held funds.
- Sweeps are operational treasury movements, not user balance credits.

This is why the backend stores:

- `User`
- `Balance`
- `LedgerEntry`
- `Payout`
- `Sweep`
- `ChainCursor`

The internal balance is the application source of truth. On-chain events are inputs that must be observed, confirmed, deduplicated, and posted to the ledger.

## 2.1 Architectural Patterns

The project uses the following patterns deliberately:

- Adapter/plugin pattern: blockchain operations are behind a `BlockchainAdapter` interface. The implemented plugin is `EvmViemAdapter`, but the core service does not care whether the chain is Sepolia, Polygon, BSC, Solana, or another supported network.
- Strategy pattern: sweep rules are behind `SweepStrategy`. The current strategy is threshold-based: skip below the token threshold, fail if gas is insufficient, sweep otherwise.
- State machine pattern: transaction lifecycle transitions are validated before payouts and sweeps move from pending to broadcast, confirmed, failed, or skipped.
- Repository pattern: Prisma is hidden behind `MoneyMovementRepository`, so business logic does not depend directly on ORM calls.
- Job/worker pattern: async blockchain work is persisted as jobs and processed by `WorkerQueue`.
- Ledger pattern: user balances move through explicit ledger entries and balance holds, not raw chain balance reads.

## 3. Deposit Design

Each user gets a deterministic deposit wallet derived from the configured HD mnemonic.

The design choice:

- User deposit wallets start from derivation index `1`.
- Index `0` is reserved for treasury fallback in local/dev mode.
- Private keys are not stored in the database.
- Deposit sync reads ERC-20 `Transfer` logs and credits only known deposit addresses.

This supports:

- deterministic recovery from a seed
- simple address generation
- no plaintext private-key persistence
- idempotent deposit processing

Deposits are keyed by:

```text
deposit:<transactionHash>:<logIndex>
```

That prevents duplicate credits if the scanner is re-run.

## 4. Finality and Confirmations

The backend does not credit every observed transaction immediately by default. It uses `DEPOSIT_CONFIRMATIONS` to decide which block height is safe to scan.

For local Hardhat tests this can be `0` or `1`, but the production equivalent would be chain-specific:

- Ethereum mainnet: more conservative confirmation depth.
- L2s: account for sequencer/finality assumptions.
- PoS chains: consider reorg behavior and finality guarantees.

The important point is that confirmation depth is a business risk parameter, not just a technical constant.

## 5. Payout Design

Payouts follow a hold-then-broadcast flow:

1. Validate address and amount.
2. Check internal available balance.
3. Move funds from `available` to `pending`.
4. Create a payout record.
5. Broadcast ERC-20 transfer from treasury.
6. Confirm transaction.
7. Release pending balance.

If broadcasting or confirmation fails:

- the payout is marked `failed`
- the held amount is returned to `available`
- the failure reason is stored

This is the minimum safe shape for a withdrawal system because it prevents balance races and preserves an audit trail.

## 6. Sweep Design

The sweep flow moves tokens from user deposit wallets to treasury.

The system checks:

- token balance is above `SWEEP_MIN_TOKEN_UNITS`
- deposit wallet has enough native gas above `SWEEP_GAS_RESERVE_WEI`

If gas is missing, the sweep is recorded as failed with:

```text
INSUFFICIENT_GAS
```

This is intentional. A real custody system needs a gas-management strategy. The MVP surfaces the failure instead of hiding it.

Production options:

- controlled gas station
- batched native-token top-ups
- account abstraction
- custody provider sweep APIs

## 7. Key Management Case

The MVP uses an HD mnemonic because it is easy to run locally and demonstrates deterministic wallet derivation.

Production should not use a plaintext mnemonic in `.env`.

Production upgrade path:

- KMS/HSM-backed signing
- encrypted seed material with strict access control
- separation between hot treasury and cold treasury
- multisig or threshold signing for large withdrawals
- withdrawal limits and policy approvals
- audit logs for all signing operations

The code avoids storing deposit private keys in the database. That is the right default even in an MVP.

## 8. Database Case

Prisma is used because the system has relational state:

- one user has one balance
- one user has many ledger entries
- one user has many payouts
- one user has many sweeps
- scanner state is stored separately as a cursor

SQLite is used by default because reviewers can run the project without provisioning Postgres.

For production, switch:

```prisma
datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
```

The service already centralizes writes through Prisma transactions, which is the part that matters architecturally.

## 9. Testing Case

The tests intentionally use Hardhat Ignition rather than pure mocks.

Why:

- Deploys the ERC-20 contract through the same deployment mechanism used locally.
- Exercises real token transfers.
- Exercises real logs.
- Exercises HTTP routes through `supertest`.
- Covers failure cases, not just the happy path.

Tested behavior:

- deposit address creation
- deposit sync and internal credit
- payout debit and token transfer
- sweep to treasury
- overdrawn payout rejection
- sweep failure when gas is missing

This matches the assessment requirement to show how the system handles failures.

## 10. Security and Risk Case

Main risks addressed in the MVP:

- Duplicate deposit processing: prevented by unique ledger IDs.
- Payout double-spend: prevented by pending holds.
- Failed withdrawal: balance rollback is explicit.
- Idle deposit funds: sweep process exists and records outcomes.
- Key persistence risk: private keys are not stored in DB.
- Scanner restart: chain cursor is stored in DB.
- Chain reorgs: deposit observations record block hashes and can be rolled back if the canonical block changes.
- Treasury liquidity: payouts check a treasury reserve before funds are held.
- API abuse: API-key authentication and rate limiting protect backend endpoints.
- Long-running operations: async jobs persist payout, sweep, deposit-sync, and reorg-check work.

Risks documented as trade-offs:

- no production KMS/HSM
- no compliance/KYC layer
- no distributed worker fleet
- no Redis-backed rate limiter

Those are acceptable MVP exclusions because the core money lifecycle and operational controls remain visible and testable.

## 11. Interview Narrative

If asked to explain the project:

> I scoped the MVP to one EVM chain and one ERC-20 asset. I treated internal balances as the source of truth, because blockchain balances alone are not sufficient for a custodial crypto-to-fiat product. Deposits are credited from confirmed transfer logs into a Prisma-backed ledger and tracked as deposit observations so reorg checks can roll back credits if block hashes change. Payouts use a hold-then-broadcast model with treasury liquidity checks so users cannot double-spend and the platform does not create withdrawals it cannot fund. Sweeps move deposit wallet funds back to treasury and explicitly record operational failures like missing gas. Long-running actions can be queued as persisted jobs. For local review I used SQLite, but the Prisma schema is shaped to move to Postgres. Hardhat Ignition is used in the tests so the API is tested against real deployed contracts and real event logs, not mocked blockchain responses. The operational dashboard uses viem to deploy and monitor contracts without requiring reviewers to run deployment commands manually.

## 12. What I Would Build Next

Highest-value next steps:

1. Move the in-process worker into a dedicated worker deployment.
2. Add idempotency keys to payout requests.
3. Add per-user authorization on top of API-key authentication.
4. Add Postgres migrations and row-level transactional constraints.
5. Add reversible pending deposits before final credit for high-value chains.
6. Add Redis-backed rate limiting.
7. Add KMS/HSM signing adapter.
8. Add structured observability: metrics, tracing, alerting.
9. Add compliance hooks for withdrawal monitoring.
10. Add admin tooling for failed sweep/payout/reorg recovery.
