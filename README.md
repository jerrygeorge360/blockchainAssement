# LedgerFlow

This is my implementation of the Nextrade backend assessment. It is a small custodial
crypto backend for handling deposits, payouts and sweeps on one EVM network.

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
returned to the user's available balance. Treasury broadcasts are serialized to prevent
nonce collisions when two payouts happen at the same time.

### Sweep

A sweep moves tokens from a user's deposit wallet to the treasury. This does not change the
user's internal balance because the user was already credited when the deposit was found.

Small balances are skipped. A sweep also fails early with `INSUFFICIENT_GAS` if the deposit
wallet does not have enough native currency to pay for gas.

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
  -> SQLite and the EVM network
```

I kept the business logic behind `MoneyMovementRepository` and `BlockchainAdapter`. This
keeps Prisma and viem details out of the money movement service and also makes it easier to
test the service with a controlled chain implementation.

## Requirements

- Node.js 22 or newer
- npm 10 or newer

## Local setup

Install the dependencies and prepare the database and contract artifacts:

```bash
npm install
cp .env.example .env
npm run db:push
npm run compile
```

Start a local Hardhat chain in the first terminal:

```bash
npx hardhat node
```

Deploy MockUSDC in a second terminal:

```bash
npm run deploy:local
```

Copy the deployed contract address into `.env` as `TOKEN_ADDRESS`, then start the API:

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

`HD_MNEMONIC` and `TREASURY_PRIVATE_KEY` are secrets. The mnemonic in `.env.example` is the
public Hardhat test mnemonic and must not be used with real funds.

If the API keys are not configured, authentication is disabled. When they are configured,
send one of these headers:

```text
x-api-key: <API_KEY>
x-admin-api-key: <ADMIN_API_KEY>
```

## Deploying and minting MockUSDC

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

Deposit sync, payouts, sweeps and reorg checks also have `/async` variants that add the
operation to the job queue.

There is a Postman collection at
[docs/nextrade.postman_collection.json](docs/nextrade.postman_collection.json).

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
- multi-block reorg rollback and cursor rewind

## Database

The project uses Prisma with SQLite by default. Balances are stored as strings and converted
to `BigInt` in the application to avoid floating-point problems.

Every balance change is written in the same database transaction as a ledger entry. The
ledger provides the history while the balance table provides the current value.

The database stores public deposit addresses and derivation indexes, but it does not store
private keys or the mnemonic.

## Current limitations

This is an assessment MVP, so I kept some infrastructure choices simple:

- SQLite is useful for local development but I would use PostgreSQL in production.
- The job worker runs in the API process. I would run it as a separate worker service.
- Rate limiting is stored in memory rather than Redis.
- Deposit scanning is manually triggered instead of running continuously.
- Deposit wallets need native currency before they can be swept.
- Signing uses environment variables. A production implementation should use KMS or an HSM.
- Payout confirmation happens in the HTTP request instead of a separate confirmation worker.

The design notes for the assessment are in
[docs/ASSESSMENT_CASE.md](docs/ASSESSMENT_CASE.md).
