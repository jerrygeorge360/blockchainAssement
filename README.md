# blockchainAssement

This is a small custodial crypto backend for handling deposits, payouts and sweeps on
Sepolia.

I used TypeScript, Express, Prisma, viem and Hardhat. The token used in the project is a
mock USDC contract with 6 decimals.

The main rule in the application is that the database balance is the source of truth for
what a user can spend. The blockchain is used to detect deposits and move tokens, but I do
not calculate a user's available balance directly from their wallet balance.

## What is included

- deterministic deposit addresses for users
- deposit scanning from ERC-20 `Transfer` events
- confirmation checks before deposits are credited
- internal available and pending balances
- payouts from a treasury wallet
- sweeping tokens from deposit wallets back to the treasury
- deposit deduplication and reorg handling
- persisted background jobs with retries
- API key authentication and rate limiting
- a dashboard for deploying, minting and monitoring MockUSDC
- CLI and HTTP options for minting test tokens

## Architecture

The code is layered. HTTP handling, the business logic, the database and the blockchain are
kept apart, and the business logic talks to the database and the chain through interfaces
rather than calling them directly.

```text
HTTP request
  -> Express route (auth, rate limit, validation)
  -> MoneyMovementService (deposit, payout, sweep, reorg, reconcile)
  -> MoneyMovementRepository  -> PrismaStore -> PostgreSQL
  -> BlockchainAdapter        -> EvmViemAdapter -> TokenClient -> viem -> Sepolia
```

The background worker drains persisted jobs and calls the same service methods.

The database balance is the source of truth for what a user can spend. I do not read a user's
spendable balance from the chain. On-chain state is two things to me: deposits I observe and
credit, and treasury or deposit wallet inventory I move. Keeping the balance internal is what
lets me apply confirmation rules, hold funds while a payout is in flight, and roll a credit
back after a reorg.

I put the database behind `MoneyMovementRepository` and the chain behind `BlockchainAdapter`,
and the service depends only on those interfaces. Prisma lives in `PrismaStore` and viem
lives in `EvmViemAdapter`. This keeps ORM and chain details out of the business logic, lets
either side be replaced, and lets the tests run the service against a controlled fake chain
instead of mocking viem.

The smaller pieces follow the same idea. Sweep policy sits in `SweepStrategy`, so the rule
(skip small balances, fail when there is no gas, otherwise sweep) can change on its own. The
payout and sweep lifecycle is guarded by `TransactionStateMachine`, which only lets a record
move from `pending` to `broadcast`, `confirmed`, `failed` or `stuck`, so a wrong transition
throws instead of leaving a bad record. Long running work can be queued as `Job` rows and run
later by the worker with retries.

### Saga and reconciliation

A database write and a blockchain broadcast cannot happen in one transaction, so I treat a
payout or sweep as a saga. The intent is written first by holding the funds, then the
transaction is broadcast with a reserved nonce, then the record is settled when the receipt
confirms. If the result is still unknown at that point, a separate reconciliation pass
(`/sync/transactions`) reads the receipt later and either confirms it, fails it and refunds
the hold, or marks it stuck. A balance is never reduced without either an external transfer or
a refund.

### Concurrency

Within a single instance I serialise two things in memory. Balance changes (user creation,
deposit sync, payout holds) run on one queue so credits and holds do not interleave. Treasury
sends run on a separate queue so two payouts cannot pick the same nonce, while the slower
confirmation waits still overlap. Treasury liquidity is also checked after subtracting held
but unconfirmed payouts, so two payouts cannot both pass the same check and overdraw the
treasury.

### Data

The main tables are `User`, `Balance`, `LedgerEntry`, `DepositObservation`, `Payout`,
`Sweep`, `ChainCursor` and `Job`. Every balance change is written in the same transaction as
a ledger entry, so the balance holds the current value and the ledger holds the history.
Deposits are credited once, keyed by transaction hash and log index, and each deposit records
its block hash so a reorg can be detected and reversed. There is a longer note on the ledger,
including how it compares to full double-entry, in [docs/LEDGER_DESIGN.md](docs/LEDGER_DESIGN.md).

The file-by-file layout is in [Project structure](#project-structure) below.

## How the money flows work

### Deposit

When a user is created, the application derives a deposit address for them. Deposit wallet
index `0` is reserved for the treasury and user addresses start from index `1`.

The deposit sync reads token transfer logs for known deposit addresses. Once a transfer has
enough confirmations, the user's internal balance is credited. A deposit is identified by
its transaction hash and log index, so running the sync more than once does not credit it
twice.

### Payout

Before sending a payout, the amount is moved from the user's available balance to pending.
The application then checks treasury liquidity and sends the token transaction.

If the transaction succeeds, the pending amount is cleared. If it fails, the amount is
returned to the user's available balance. If confirmation is unknown, the hold remains
pending until reconciliation finds a receipt. Treasury broadcasts reserve and reuse one
nonce during bounded retries and are serialized to prevent concurrent nonce collisions.

### Sweep

A sweep moves tokens from a user's deposit wallet to the treasury. This does not change the
user's internal balance because the user was already credited when the deposit was found.

Small balances are skipped. A sweep also fails early with `INSUFFICIENT_GAS` if the deposit
wallet does not have enough native currency to pay for gas.

The sweep record is created before broadcast. The transaction hash, nonce and broadcast
time are stored after submission. Confirmed sweeps get a ledger entry; failed sweeps do not.
Unknown transactions remain unsettled until reconciliation checks them again.

## Project structure

```text
contracts/                         MockUSDC Solidity contract
ignition/modules/                  Hardhat Ignition deployment module
prisma/schema.prisma               database models
public/index.html                  contract operations dashboard
scripts/mint.ts                    MockUSDC mint CLI
src/app.ts                         Express routes and middleware
src/moneyMovementService.ts        deposit, payout, sweep and reorg logic
src/blockchain/                    blockchain interface and viem implementation
src/chain/                         viem clients and ERC-20 calls
src/store/                         repository interface and Prisma implementation
src/workerQueue.ts                 persisted background job runner
src/deploymentService.ts           deploy, mint and monitor operations
test/                              unit and integration tests
```

The request flow is roughly:

```text
HTTP request
  -> Express route
  -> MoneyMovementService
  -> repository and blockchain adapter
  -> PostgreSQL and the EVM network
```

I kept the business logic behind `MoneyMovementRepository` and `BlockchainAdapter`. This
keeps Prisma and viem details out of the money movement service and also makes it easier to
test the service with a controlled chain implementation.

## Requirements

- Node.js 22 or newer
- npm 10 or newer
- Docker with Docker Compose

## Local setup

The application runs locally but connects to Sepolia. You do not need to start a local
Hardhat node or deploy another token contract just to review it.

The public testnet details are:

| Item | Value |
| --- | --- |
| Network | Ethereum Sepolia |
| Chain ID | `11155111` |
| MockUSDC | `0x21a2d4637eEd54F490701bE3d42Fcd041f13C588` |
| Decimals | `6` |
| Explorer | [View MockUSDC on Sepolia Etherscan](https://sepolia.etherscan.io/address/0x21a2d4637eEd54F490701bE3d42Fcd041f13C588) |

First install the dependencies, start PostgreSQL and apply the migrations:

```bash
npm install
cp .env.example .env
npm run db:up
npm run db:migrate:deploy
npm run compile
```

Before starting the API, edit `.env` and provide:

- your own Sepolia RPC URL from Alchemy, Infura or another provider
- a new disposable test mnemonic
- a treasury address controlled by the configured signer
- optional API and admin API keys

The RPC URL used for the hosted demo is not committed because it contains a private provider
key. A reviewer should replace `YOUR_API_KEY` in this value:

```env
RPC_URL=https://eth-sepolia.g.alchemy.com/v2/YOUR_API_KEY
CHAIN_ID=11155111
TOKEN_ADDRESS=0x21a2d4637eEd54F490701bE3d42Fcd041f13C588
```

For the full payout flow, `TREASURY_ADDRESS` must belong to the wallet used by the backend.
The easiest setup is to use a disposable Sepolia wallet, set its address as
`TREASURY_ADDRESS`, and set its private key as `TREASURY_PRIVATE_KEY`. The mnemonic is still
used to derive user deposit wallets. Do not use a wallet or mnemonic that holds real funds.

Once `.env` has been updated, start the API:

```bash
npm start
```

The API runs on `http://localhost:3000` and the operations dashboard is available at
`http://localhost:3000/dashboard`.

## Environment variables

The full example is in [.env.example](.env.example). These are the important values:

| Variable | Use |
| --- | --- |
| `DATABASE_URL` | Prisma database connection |
| `DIRECT_URL` | direct PostgreSQL connection used by Prisma migrations |
| `TEST_DATABASE_URL` | isolated PostgreSQL schema used by the test suite |
| `RPC_URL` | RPC endpoint for the selected EVM network |
| `CHAIN_ID` | selected chain ID |
| `TOKEN_ADDRESS` | deployed MockUSDC contract |
| `TREASURY_ADDRESS` | address used for treasury operations |
| `TREASURY_PRIVATE_KEY` | optional treasury key; HD index `0` is used when omitted |
| `HD_MNEMONIC` | seed phrase used to derive treasury and deposit wallets |
| `DEPOSIT_CONFIRMATIONS` | confirmations required before crediting a deposit |
| `TREASURY_MIN_TOKEN_UNITS` | token reserve that payouts cannot use |
| `SWEEP_MIN_TOKEN_UNITS` | minimum balance worth sweeping |
| `SWEEP_GAS_RESERVE_WEI` | minimum native balance needed for a sweep |
| `API_KEY` | protects the normal API routes |
| `ADMIN_API_KEY` | protects deployment, mint and monitor routes |
| `WORKER_ENABLED` | enables the in-process job worker |
| `MIGRATE_ON_START` | apply Prisma migrations automatically on startup (default on; set `false`/`0`/`no`/`off` to disable) |
| `CHAIN_SEND_MAX_ATTEMPTS` | bounded retries before a transaction submission is accepted |
| `TX_CONFIRMATION_TIMEOUT_MS` | request wait time before reconciliation takes over |
| `TX_STUCK_AFTER_MS` | age at which an unconfirmed transaction is marked stuck |

`RPC_URL`, `HD_MNEMONIC` and `TREASURY_PRIVATE_KEY` should not be committed. Use disposable
Sepolia wallets only. The values in `.env.example` are placeholders and must be replaced.

If the API keys are not configured, authentication is disabled. When they are configured,
send one of these headers:

```text
x-api-key: <API_KEY>
x-admin-api-key: <ADMIN_API_KEY>
```

## Render and Supabase

Create a Supabase project, open its database connection settings and copy both connection
URLs. On Render, create a Web Service from this repository and use:

```text
Build Command: npm install && npm run build
Start Command: npm start
Health Check Path: /health
```

The service applies pending Prisma migrations automatically on startup (controlled by
`MIGRATE_ON_START`, on by default), so a fresh deploy provisions its own tables with no
manual migration step. Migrations run through `DIRECT_URL` (the Supabase direct connection,
not the pooled one) and the service aborts startup if they fail. To run migrations as a
separate release step instead, set `MIGRATE_ON_START=false` and restore
`npm run db:migrate:deploy &&` in front of the start command.

Add the values from `.env.example` to the Render environment, with these changes:

- `DATABASE_URL` is the Supabase pooled connection URL.
- `DIRECT_URL` is the Supabase direct connection URL used for migrations.
- `TEST_DATABASE_URL` is only needed locally and should be omitted on Render.
- `RPC_URL` must contain your own Sepolia provider key.
- `HD_MNEMONIC` and `TREASURY_PRIVATE_KEY` must be disposable Sepolia credentials.
- `API_KEY` and `ADMIN_API_KEY` should be long random values. Requests without the correct
  header will return `401 UNAUTHORIZED`.

The Render free service can sleep when idle, so the in-process worker is not guaranteed to
run continuously. Manual sync from the dashboard or API is still available after the
service wakes up.

## Deploying and minting MockUSDC

The Sepolia contract above is already deployed, so normally you only need to mint test
tokens to your own treasury or deposit address. Deploying another contract is optional.

The dashboard provides the easiest flow:

1. Open `/dashboard`.
2. Enter the admin API key if authentication is enabled.
3. Deploy a new MockUSDC contract or enter an existing contract address.
4. Enter the recipient and the amount to mint.
5. Mint the tokens and refresh the monitor to confirm the new total supply.
6. Set `TOKEN_ADDRESS` to that contract address and restart the API if necessary.

MockUSDC uses 6 decimals. The dashboard and mint CLI accept normal token amounts, so `1000`
means 1,000 mUSDC and becomes `1000000000` base units on-chain.

The same mint operation can be run from the terminal:

```bash
# mint to TREASURY_ADDRESS using TOKEN_ADDRESS
npm run mint -- --amount 1000

# specify the recipient and contract
npm run mint -- --amount 25.5 \
  --to 0xRecipientAddress \
  --token 0xMockUSDCAddress
```

To use `.env.production` instead of `.env`:

```bash
DOTENV_CONFIG_PATH=.env.production npm run mint -- --amount 1000
```

The mock contract allows any address to call `mint`. That is intentional for testing and
is not suitable for a real token.

## API routes

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/health` | health check; no authentication required |
| `POST` | `/users` | create a user and derive a deposit address |
| `GET` | `/users/:id/deposit-address` | get a user's deposit address |
| `GET` | `/users/:id/balance` | get internal available and pending balances |
| `POST` | `/sync/deposits` | scan and credit confirmed deposits |
| `POST` | `/sync/reorg-check` | check recent deposits for reorgs |
| `POST` | `/sync/transactions` | reconcile pending, broadcast and stuck transactions |
| `POST` | `/payouts` | create and process a payout |
| `GET` | `/payouts/:id` | get a payout |
| `POST` | `/sweeps` | sweep one user or all users |
| `GET` | `/treasury/liquidity` | check treasury liquidity and reservations |
| `GET` | `/jobs` | list background jobs |
| `GET` | `/jobs/:id` | get one background job |
| `POST` | `/admin/contracts/mock-usdc/deploy` | deploy MockUSDC |
| `POST` | `/admin/contracts/mock-usdc/mint` | mint MockUSDC |
| `GET` | `/admin/contracts/deployments` | list contract deployments |
| `GET` | `/admin/contracts/monitor` | read current contract state |

Deposit sync, payouts, sweeps, reorg checks and transaction reconciliation have `/async`
variants that add the operation to the job queue. The worker also runs reconciliation each
time it drains the queue.

There is a Postman collection at
[docs/blockchainAssement.postman_collection.json](docs/blockchainAssement.postman_collection.json).

## Basic API example

Create a user:

```bash
curl -X POST http://localhost:3000/users \
  -H 'content-type: application/json' \
  -H 'x-api-key: YOUR_API_KEY' \
  -d '{"id":"alice"}'
```

After sending MockUSDC to the returned deposit address, run the deposit sync and check the
internal balance:

```bash
curl -X POST http://localhost:3000/sync/deposits \
  -H 'x-api-key: YOUR_API_KEY'

curl http://localhost:3000/users/alice/balance \
  -H 'x-api-key: YOUR_API_KEY'
```

Create a payout:

```bash
curl -X POST http://localhost:3000/payouts \
  -H 'content-type: application/json' \
  -H 'x-api-key: YOUR_API_KEY' \
  -d '{
    "userId":"alice",
    "toAddress":"0x000000000000000000000000000000000000dEaD",
    "amount":"1000000"
  }'
```

Payout and balance amounts use base units. For this token, `1000000` is 1 mUSDC.

## Tests

Run the test suite with:

```bash
npm test
```

The integration tests use a real Hardhat chain and actual token transfers. They cover the
normal deposit, payout and sweep flow as well as:

- duplicate deposit syncs
- payouts with insufficient user balance
- deposit wallets without gas
- concurrent payout nonce handling
- concurrent payouts competing for treasury liquidity
- bounded transaction send retries using the same nonce
- stuck transaction detection and later confirmation
- failed sweeps without confirmed sweep ledger entries
- multi-block reorg rollback and cursor rewind

## Database

The project uses Prisma with PostgreSQL. Locally, `npm run db:up` starts PostgreSQL 16 in
Docker. The application and test suite use separate schemas in the same local database.
Balances are stored as strings and converted to `BigInt` in the application to avoid
floating-point problems.

Production uses the same Prisma schema and migrations. For Supabase, set `DATABASE_URL` to
the pooled connection URL and `DIRECT_URL` to the direct connection URL from the Supabase
database settings. Set both values in the hosting provider's environment variables and run
`npm run db:migrate:deploy` during deployment. Database passwords must not be committed.

Every balance change is written in the same database transaction as a ledger entry. The
ledger provides the history while the balance table provides the current value.

The database stores public deposit addresses and derivation indexes, but it does not store
private keys or the mnemonic.

## Current limitations

This is an assessment MVP, so I kept some infrastructure choices simple:

- A single PostgreSQL container is enough locally; production availability and backups are
  handled by the database provider.
- The job worker runs in the API process. I would run it as a separate worker service.
- Rate limiting is stored in memory rather than Redis.
- Deposit scanning is manually triggered instead of running continuously.
- Deposit wallets need native currency before they can be swept.
- Signing uses environment variables. A production implementation should use KMS or an HSM.
- The API waits briefly for confirmation, and the in-process worker reconciles transactions
  that remain pending. A production deployment should use a dedicated worker.
- Database writes and blockchain broadcasts cannot share one ACID transaction. Persisted
  states, hashes, nonces and reconciliation provide a saga, but a narrow crash window still
  exists between node acceptance and saving the returned transaction hash.

The design notes for the assessment are in
[docs/ASSESSMENT_CASE.md](docs/ASSESSMENT_CASE.md).
