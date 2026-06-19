# Nextrade — Crypto-to-Fiat Core Backend (MVP)

A TypeScript backend that implements the core money-movement lifecycle for a custodial
crypto-to-fiat platform on a **single EVM chain**: **deposits**, **payouts**, and
**sweeps**. The emphasis is on correctness, custody boundaries, failure handling, and
auditability — not feature breadth.

> Scope chosen for the assessment:
> - **Chain / environment:** one EVM network (local Hardhat, chain id `31337`).
> - **Asset:** ERC-20 `MockUSDC` (6 decimals).
> - **Stack:** Express + viem + TypeScript, Prisma ORM (SQLite locally, Postgres-shaped).
> - **Tooling:** Hardhat + Hardhat Ignition for compile/deploy/test.

For the *why* behind the design, see [docs/ASSESSMENT_CASE.md](docs/ASSESSMENT_CASE.md).

---

## 1. The three money movements

| Movement | What it does | Endpoint |
| --- | --- | --- |
| **Deposit** | Each user gets a unique, deterministic deposit address. Incoming ERC-20 `Transfer` logs are observed, confirmed, deduplicated, and credited to the user's internal balance. | `POST /sync/deposits` |
| **Payout** | Withdraw to an external address using a **hold → broadcast → confirm/release** flow funded from the treasury. | `POST /payouts` |
| **Sweep** | Move idle funds from per-user deposit wallets back to the treasury so they don't sit idle. | `POST /sweeps` |

The **internal ledger is the source of truth** for user spendable funds. On-chain balances
are treated as *observed inputs* (for deposits) and *operational inventory* (for
payouts/sweeps) — never as the user's accounting state.

---

## 2. How the constraints are met

The assessment lists four hard constraints. Here is where each is satisfied:

- **Single chain, single environment** — one chain id, one RPC, one token. No
  multi-chain abstractions are exercised at runtime (though the adapter boundary keeps
  the option open).
- **User balances tracked internally** — `Balance` (available / pending) is mutated only
  through explicit `LedgerEntry` rows inside Prisma transactions. Balances are never
  inferred from chain reads.
- **Key / seed management best practices** — deposit wallets are **derived** from an HD
  mnemonic (`m/44'/60'/0'/0/index`); **private keys are never persisted**. Index `0` is
  reserved for the treasury fallback; user wallets start at index `1`. The mnemonic is the
  only secret, and the documented production path replaces it with KMS/HSM signing.
- **Failures are handled, not just the happy path** — overdrawn payouts, treasury
  illiquidity, reverted transactions, duplicate deposit syncs, deposit wallets without gas
  for sweeping, chain reorgs, and concurrent treasury spends are all handled explicitly and
  covered by tests.

---

## 3. Architecture

```text
Client / API
  → Express routes + middleware (auth, rate limit, validation)      src/app.ts
    → MoneyMovementService            (business rules, orchestration) src/moneyMovementService.ts
      → MoneyMovementRepository       (persistence interface)         src/store/moneyMovementRepository.ts
        → PrismaStore                 (SQLite implementation)         src/store/prismaStore.ts
      → BlockchainAdapter             (chain interface)               src/blockchain/blockchainAdapter.ts
        → EvmViemAdapter              (viem plugin)                   src/blockchain/plugins/evmViemAdapter.ts
          → TokenClient / viem clients                                src/chain/*
  → WorkerQueue                       (async jobs, persisted)         src/workerQueue.ts
  → DeploymentService                 (deploy/monitor contract)       src/deploymentService.ts
```

**Patterns used deliberately:**

- **Adapter / plugin** — the service depends on `BlockchainAdapter`, not on viem or any
  specific chain. Swapping chains means writing a new plugin, not touching business logic.
- **Repository** — Prisma is hidden behind `MoneyMovementRepository`; the service issues no
  ORM calls directly.
- **Ledger** — balances move through append-only ledger entries and `available`/`pending`
  holds, giving a full audit trail.
- **State machine** — `TransactionStateMachine` validates payout/sweep transitions
  (`pending → broadcast → confirmed | failed | skipped`).
- **Strategy** — sweep rules live behind `SweepStrategy` (`ThresholdSweepStrategy`:
  skip-below-threshold / fail-on-no-gas / sweep).
- **Job / worker** — long-running blockchain work is persisted as `Job` rows and drained by
  an in-process `WorkerQueue` with retry + backoff.

---

## 4. Correctness & edge cases

These are the parts I'd most want a reviewer to look at:

- **Idempotent deposits.** Each credit is keyed `deposit:<txHash>:<logIndex>`. Re-running
  the scanner cannot double-credit. A persisted `ChainCursor` lets the scanner resume.
- **Confirmation depth as a business parameter.** `DEPOSIT_CONFIRMATIONS` controls how far
  behind head the scanner credits, reflecting per-chain finality risk.
- **Hold-then-broadcast payouts.** Funds move `available → pending` *before* broadcast. On
  success the hold is released; on any failure the held amount is returned to `available`
  and the reason is recorded — so a failed withdrawal can never silently lose user funds.
- **Treasury liquidity is reservation-aware.** A payout is admitted only if the treasury's
  spendable balance, **net of already-held in-flight payouts**, covers it. This closes a
  time-of-check/time-of-use race where two concurrent payouts could each pass against the
  same on-chain balance and jointly overdraw the treasury.
- **Serialized treasury broadcasts.** Treasury transfers are serialized so concurrent
  payouts can't collide on the same nonce; confirmation waits still overlap.
- **Reorg awareness.** Confirmed deposits are stored as `DepositObservation`s with their
  block hash. `POST /sync/reorg-check` re-reads block hashes within a depth window; on a
  mismatch the credit is rolled back, a compensating ledger entry is written, and the scan
  cursor rewinds to **just before the earliest reorged block** so every affected block is
  re-scanned.
- **Single-writer serialization.** User creation, deposit sync, and payout holds run
  through an in-process promise queue to avoid interleaved balance mutations.

---

## 5. Requirements

- Node.js **22+**
- npm **10+**

## 6. Setup

```bash
npm install                 # also runs prisma generate (postinstall)
cp .env.example .env
npm run db:push             # create the SQLite schema (dev.db)
npm run compile             # compile MockUSDC -> artifacts/
```

Key environment variables (full list in [.env.example](.env.example)):

| Variable | Meaning | Default |
| --- | --- | --- |
| `RPC_URL` / `CHAIN_ID` | EVM endpoint and chain id | `http://127.0.0.1:8545` / `31337` |
| `TOKEN_ADDRESS` | Deployed `MockUSDC` address (**required**) | — |
| `TREASURY_ADDRESS` | Hot treasury address | — |
| `TREASURY_PRIVATE_KEY` | Optional explicit treasury key; otherwise HD index `0` | — |
| `HD_MNEMONIC` | Seed for deterministic deposit wallets (**required**) | — |
| `DEPOSIT_CONFIRMATIONS` | Confirmation depth before crediting | `1` |
| `SWEEP_MIN_TOKEN_UNITS` | Skip sweeps below this | `1_000_000` (1 USDC) |
| `SWEEP_GAS_RESERVE_WEI` | Min native balance to attempt a sweep | `1e15` |
| `TREASURY_MIN_TOKEN_UNITS` | Treasury reserve kept back from payouts | `10_000_000` (10 USDC) |
| `API_KEY` / `ADMIN_API_KEY` | Optional auth (≥16 chars) | unset = open |
| `WORKER_ENABLED` / `WORKER_POLL_MS` | In-process worker toggle / interval | `true` / `2000` |
| `REORG_CHECK_DEPTH` | Default reorg scan depth | `12` |

> If `API_KEY`/`ADMIN_API_KEY` are unset, auth middleware is a no-op (handy for local
> review). Set them to enable `x-api-key` / `x-admin-api-key` enforcement.

## 7. Run locally

```bash
# terminal 1 — local chain
npx hardhat node

# terminal 2 — compile + deploy the token
npm run compile
npm run deploy:local          # or deploy via the dashboard (below)
# copy the deployed address into .env as TOKEN_ADDRESS

# terminal 3 — API
npm start                     # http://localhost:3000
```

**Operations dashboard:** open `http://localhost:3000/dashboard` to follow the complete
contract setup flow: deploy or select `MockUSDC`, mint test liquidity to a wallet, and
monitor total supply and live chain state. Enter your `ADMIN_API_KEY` if configured.

## 8. Contract setup flow

The same flow is available through the dashboard, HTTP API, and CLI. `MockUSDC` has six
decimals, but the mint interfaces accept a human-readable amount: `1000` means 1,000 mUSDC
and is submitted on-chain as `1000000000` base units.

### Option A: dashboard

1. Open `/dashboard` and enter `ADMIN_API_KEY`.
2. Deploy a new contract or paste an existing `MockUSDC` address.
3. Enter the recipient (normally the treasury address) and amount, then click **Mint mUSDC**.
4. Refresh chain state and verify that total supply increased.
5. Set `TOKEN_ADDRESS` to the selected contract address and restart the API if it changed.

### Option B: mint CLI

The CLI uses `RPC_URL`, `CHAIN_ID`, `TOKEN_ADDRESS`, `TOKEN_DECIMALS`, and the configured
treasury signer from `.env`. The signer pays native gas; the recipient receives mUSDC.

```bash
# mint 1,000 mUSDC to TREASURY_ADDRESS
npm run mint -- --amount 1000

# choose a recipient and/or contract explicitly
npm run mint -- --amount 25.5 \
  --to 0xRecipientAddress \
  --token 0xMockUSDCAddress

# use a different env file
DOTENV_CONFIG_PATH=.env.production npm run mint -- --amount 1000
```

### Option C: admin API

```bash
curl -s -X POST http://localhost:3000/admin/contracts/mock-usdc/mint \
  -H 'content-type: application/json' \
  -H 'x-admin-api-key: change-this-admin-key' \
  -d '{
    "address":"0xMockUSDCAddress",
    "to":"0xRecipientAddress",
    "amount":"1000"
  }'
```

`address` is optional: when omitted, the backend uses the latest deployment stored in
Prisma, then falls back to `TOKEN_ADDRESS`. This mock contract intentionally allows anyone
to mint and must never be treated as a production stablecoin.

## 9. Run tests

```bash
npm test
```

The suite deploys `MockUSDC` through Hardhat Ignition, prepares the Prisma DB, and drives
the **real HTTP API against real on-chain transactions and event logs** (not mocks):

- deposit address creation + deposit sync credits internal balance
- payout debits internal balance and transfers tokens externally
- sweep moves deposit-wallet funds to treasury
- overdrawn payout is rejected without touching available balance
- sweep fails cleanly (`INSUFFICIENT_GAS`) when a deposit wallet has no gas
- **two concurrent payouts** don't collide on a treasury nonce (both confirm)
- **two concurrent payouts** that jointly exceed liquidity → exactly one is rejected
- a **multi-block reorg** rolls back affected credits and rewinds the cursor to the
  earliest reorged block (uses a controllable chain stub for determinism)

---

## 10. API reference & examples

Auth headers (only needed if the keys are configured):

```bash
-H 'x-api-key: change-this-api-key'          # user/API routes
-H 'x-admin-api-key: change-this-admin-key'  # /admin routes
```

| Method & path | Purpose |
| --- | --- |
| `GET /health` | Liveness (no auth) |
| `POST /users` | Create user + derive deposit address |
| `GET /users/:id/deposit-address` | Fetch a user's deposit address |
| `GET /users/:id/balance` | Internal available / pending balance |
| `POST /sync/deposits` | Scan + credit confirmed deposits |
| `POST /sync/reorg-check` | Re-validate confirmed deposits, roll back reorged ones |
| `POST /payouts` | Synchronous payout (hold → broadcast → confirm) |
| `GET /payouts/:id` | Payout status |
| `POST /sweeps` | Sweep one user (`{userId}`) or all (`{}`) |
| `GET /treasury/liquidity` | Treasury balance, reserve, in-flight, available |
| `POST /sync/deposits/async`, `/payouts/async`, `/sweeps/async`, `/sync/reorg-check/async` | Enqueue as worker jobs |
| `GET /jobs`, `GET /jobs/:id` | Inspect worker jobs |
| `POST /admin/contracts/mock-usdc/deploy` | Deploy token (admin) |
| `POST /admin/contracts/mock-usdc/mint` | Mint human-readable mUSDC amount (admin) |
| `GET /admin/contracts/deployments` | List deployments (admin) |
| `GET /admin/contracts/monitor` | Live contract state (admin) |

Create a user:

```bash
curl -s -X POST http://localhost:3000/users \
  -H 'content-type: application/json' -d '{"id":"alice"}'
```

Fund a deposit address locally (Hardhat console), then sync:

```bash
npx hardhat console --network localhost
```
```js
const [wallet] = await viem.getWalletClients();
const token = await viem.getContractAt("MockUSDC", process.env.TOKEN_ADDRESS);
await token.write.mint([wallet.account.address, 100_000_000n]);
await token.write.transfer(["<USER_DEPOSIT_ADDRESS>", 25_000_000n]);
```
```bash
curl -s -X POST http://localhost:3000/sync/deposits -H 'content-type: application/json' -d '{}'
curl -s http://localhost:3000/users/alice/balance
```

Payout, then sweep:

```bash
curl -s -X POST http://localhost:3000/payouts -H 'content-type: application/json' \
  -d '{"userId":"alice","toAddress":"0x000000000000000000000000000000000000dEaD","amount":"1000000"}'

curl -s -X POST http://localhost:3000/sweeps -H 'content-type: application/json' \
  -d '{"userId":"alice"}'
```

Treasury liquidity / reorg check / jobs:

```bash
curl -s http://localhost:3000/treasury/liquidity
curl -s -X POST http://localhost:3000/sync/reorg-check -H 'content-type: application/json' -d '{"depth":12}'
curl -s http://localhost:3000/jobs
```

A ready-to-import Postman collection lives at
[docs/nextrade.postman_collection.json](docs/nextrade.postman_collection.json).

---

## 11. Database

Prisma with SQLite by default (`DATABASE_URL="file:./dev.db"`). Schema in
[prisma/schema.prisma](prisma/schema.prisma): users, balances, ledger entries, payouts,
sweeps, deposit observations, scan cursor, async jobs, and contract deployments. **No
private keys are stored.** Inspect with `npx prisma studio`.

To move to Postgres for production, switch the datasource provider — the model structure
is unchanged.

---

## 12. Trade-offs (MVP scope)

- **SQLite** for easy local review; production uses Postgres with the same models.
- **In-process worker** drained in-process for reviewability; production runs dedicated
  workers with DB-level locking or a managed queue.
- **In-memory rate limiter**; production uses a shared store (Redis).
- **Payouts wait one confirmation in the request path** for simplicity; production
  broadcasts fast and confirms asynchronously.
- **Manual deposit sync** via `POST /sync/deposits`; production runs a continuous scanner
  over finalized blocks.
- **Sweeps need gas on each deposit wallet**; production needs a gas station / batched
  top-ups / account abstraction. The MVP surfaces `INSUFFICIENT_GAS` rather than hiding it.
- **Plaintext mnemonic in `.env`** for local determinism only; production uses KMS/HSM.
- **Reorg rollback handles the credited case**; an operator workflow for deficits (funds
  already spent before a reorg is detected) is documented but not built.

## 13. What I'd build next

KMS/HSM signing adapter · dedicated worker deployment · payout idempotency keys · per-user
authorization · Postgres migrations · reversible pending deposits for high-value chains ·
Redis rate limiting · metrics/tracing/alerting · compliance hooks · admin recovery tooling.
```
