# Nextrade Senior Backend Engineer Assessment

TypeScript backend MVP for the core crypto money movement lifecycle on one chain.

Chosen scope:

- Chain: EVM-compatible local Hardhat network
- Asset: ERC-20 `MockUSDC` with 6 decimals
- Test/deployment tooling: Hardhat Ignition
- Backend: Express + viem + TypeScript
- Persistence: Prisma ORM with SQLite by default
- Contract operations: browser dashboard backed by viem deployment APIs

## What This Implements

- Deposit address creation per user using deterministic HD wallet derivation.
- Deposit sync from on-chain ERC-20 `Transfer` logs into internal balances.
- Payouts from treasury wallet to external addresses with internal balance holds.
- Sweeps from user deposit wallets back to treasury so funds do not sit idle.
- Failure handling for invalid users, overdrawn payouts, reverted transactions, duplicate deposit syncs, and deposit wallets without gas for sweeping.
- Async worker queue for deposit sync, payouts, sweeps, and reorg checks.
- Reorg-aware deposit observations with rollback support.
- Treasury liquidity reserve checks before payouts.
- API-key authentication and in-memory rate limiting.

## Architecture

```text
Client/API
  -> Express routes
  -> MoneyMovementService
  -> MoneyMovementRepository interface
  -> PrismaStore repository implementation
  -> BlockchainAdapter interface
  -> EvmViemAdapter plugin
  -> TokenClient / viem public and wallet clients
  -> SQLite database + Hardhat EVM + Ignition-deployed MockUSDC
```

Patterns used:

- Adapter/plugin pattern: `MoneyMovementService` depends on `BlockchainAdapter`, not EVM, viem, Sepolia, Polygon, BSC, or Solana specifics.
- Strategy pattern: sweep behavior is isolated behind `SweepStrategy`; the MVP uses `ThresholdSweepStrategy`.
- State machine pattern: payout/sweep lifecycle transitions are validated by `TransactionStateMachine`.
- Repository pattern: database access is behind `MoneyMovementRepository`; Prisma is the current implementation.
- Job/worker pattern: async blockchain tasks are persisted as `Job` records and drained by `WorkerQueue`.
- Ledger pattern: internal balances are updated through ledger entries, not inferred directly from chain balances.

For the assessment rationale, see:

```text
docs/ASSESSMENT_CASE.md
```

The internal balance is the source of truth for user spendable funds. On-chain balances are observed inputs for deposits and operational inventory for payouts/sweeps.

Deposit addresses are derived from `HD_MNEMONIC`:

- Index `0` is reserved for the treasury fallback wallet.
- User deposit wallets start at index `1`.
- Private keys are not stored in the database.

For production, I would replace the mnemonic environment variable with KMS/HSM-backed signing, move the Prisma datasource from SQLite to Postgres, and run the worker queue as a dedicated worker deployment.

## Requirements

- Node.js 22+
- npm 10+

## Setup

```bash
npm install
cp .env.example .env
npm run db:push
npm run compile
```

## Run Tests

The test suite deploys `MockUSDC` through Hardhat Ignition, prepares the Prisma database, and exercises the HTTP API against real local-chain transactions.

```bash
npm test
```

Covered scenarios:

- User creation and deposit address generation.
- Deposit sync credits internal balance from ERC-20 transfer logs.
- Payout debits internal balance and sends tokens externally.
- Sweep moves deposit-wallet funds to treasury.
- Overdrawn payout rejection.
- Sweep failure when the deposit wallet lacks gas.

## Run Locally

Start a local chain:

```bash
npx hardhat node
```

Compile contracts in a second terminal:

```bash
npm run compile
```

Start the API:

```bash
npm start
```

Open the dashboard:

```text
http://localhost:3000/dashboard
```

From the dashboard, you can:

- deploy `MockUSDC`
- list previous deployments
- monitor the latest deployment or a specific contract address

Set `ADMIN_API_KEY` in `.env` and enter the same value in the dashboard. Admin routes use the `x-admin-api-key` header when this value is configured.

The CLI deployment script is still available for reviewers who prefer Hardhat Ignition directly:

```bash
npm run deploy:local
```

Copy the deployed or dashboard-created `MockUSDC` address into `.env` as `TOKEN_ADDRESS` before using deposit, payout, and sweep endpoints.

## API Examples

If `API_KEY` is configured, include it on API requests:

```bash
-H 'x-api-key: change-this-api-key'
```

Admin dashboard/API requests use:

```bash
-H 'x-admin-api-key: change-this-admin-key'
```

Create a user:

```bash
curl -s -X POST http://localhost:3000/users \
  -H 'content-type: application/json' \
  -d '{"id":"alice"}'
```

Get deposit address:

```bash
curl -s http://localhost:3000/users/alice/deposit-address
```

Sync deposits after tokens are transferred to the deposit address:

```bash
curl -s -X POST http://localhost:3000/sync/deposits \
  -H 'content-type: application/json' \
  -d '{}'
```

For a local manual deposit, mint and transfer from a Hardhat console:

```bash
npx hardhat console --network localhost
```

```js
const [wallet] = await viem.getWalletClients();
const token = await viem.getContractAt("MockUSDC", process.env.TOKEN_ADDRESS);
await token.write.mint([wallet.account.address, 100_000_000n]);
await token.write.transfer(["<USER_DEPOSIT_ADDRESS>", 25_000_000n]);
```

Check balance:

```bash
curl -s http://localhost:3000/users/alice/balance
```

Create payout:

```bash
curl -s -X POST http://localhost:3000/payouts \
  -H 'content-type: application/json' \
  -d '{"userId":"alice","toAddress":"0x000000000000000000000000000000000000dEaD","amount":"1000000"}'
```

Sweep one user:

```bash
curl -s -X POST http://localhost:3000/sweeps \
  -H 'content-type: application/json' \
  -d '{"userId":"alice"}'
```

Sweep all users:

```bash
curl -s -X POST http://localhost:3000/sweeps \
  -H 'content-type: application/json' \
  -d '{}'
```

Queue an async payout:

```bash
curl -s -X POST http://localhost:3000/payouts/async \
  -H 'content-type: application/json' \
  -H 'x-api-key: change-this-api-key' \
  -d '{"userId":"alice","toAddress":"0x000000000000000000000000000000000000dEaD","amount":"1000000"}'
```

Inspect worker jobs:

```bash
curl -s http://localhost:3000/jobs \
  -H 'x-api-key: change-this-api-key'
```

Run a reorg check:

```bash
curl -s -X POST http://localhost:3000/sync/reorg-check \
  -H 'content-type: application/json' \
  -H 'x-api-key: change-this-api-key' \
  -d '{"depth":12}'
```

Check treasury liquidity:

```bash
curl -s http://localhost:3000/treasury/liquidity \
  -H 'x-api-key: change-this-api-key'
```

## Database

By default, Prisma uses SQLite:

```text
DATABASE_URL="file:./dev.db"
```

The schema is defined in:

```text
prisma/schema.prisma
```

It stores users, internal balances, ledger entries, payouts, sweeps, async jobs, contract deployments, deposit observations, and the deposit scanner cursor. It does not store private keys.

Prepare the database:

```bash
npm run db:push
```

Open Prisma Studio if you want to inspect state:

```bash
npx prisma studio
```

## Trade-Offs

- SQLite keeps the assessment easy to run locally. Production should use Postgres with the same Prisma model structure.
- The worker queue is persisted in Prisma and drained in-process for reviewability. Production should run dedicated workers with database-level locking or a managed queue.
- Reorg rollback handles confirmed deposit observations whose block hash changes. Production should also add operator workflows for deficits if a user spends funds before a reorg is detected.
- Rate limiting is in-memory for this MVP. Production should use a shared store such as Redis.
- Payouts wait for one confirmation in the request path to keep the MVP simple. Production should broadcast quickly and confirm asynchronously.
- Deposit sync is manual through `POST /sync/deposits`. Production should run a worker that continuously scans finalized blocks.
- Sweeps require gas on each deposit wallet. Production systems usually operate a gas station or account-abstraction strategy to fund sweep gas safely.
- The mock token is mintable for local testing only.

## Submission Notes

Suggested email subject:

```text
Senior Backend Engineer Assessment – Jerry George
```
