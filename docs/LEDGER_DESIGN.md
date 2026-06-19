# Ledger design: current model, double-entry, and reconciliation

This note explains how balances are tracked today, why that is a deliberate MVP choice,
what a true double-entry ledger would look like for this domain, and the reconciliation
invariant that guards solvency in the meantime.

## What the project does today (single-entry + cached balance)

Two structures work together:

- **`Balance`** — one row per user with `available` and `pending` columns. This is the
  *current state*, updated in place inside a Prisma transaction.
- **`LedgerEntry`** — an append-only event log. Each row has **one `userId`, one `amount`,
  one `type`** (`deposit`, `payout_hold`, `payout_release`, `sweep`,
  `deposit_reorg_rollback`) and a `status`.

This is **single-entry / single-sided**: a ledger row records "something happened to one
user," and the direction (credit / debit / hold) is implied by `type` + `status` rather
than by a signed posting against a named account. The `Balance` columns are the source of
truth for spendable funds; the ledger is the audit trail.

This is enough to demonstrate the money-movement lifecycle and its failure handling
(idempotent deposits, hold-then-broadcast payouts, reversals, reorg rollback). Its honest
limitation: **there is no built-in conservation guarantee.** Nothing in the schema forces
"money in == money out," so a logic bug could in principle move a balance without a matching
counter-movement and nothing would complain.

## What a true double-entry ledger would look like

In double-entry bookkeeping, **every transaction posts to at least two accounts and the
postings sum to zero** — value only moves *between* accounts, it is never created or
destroyed. For this domain the chart of accounts would be roughly:

- `user:<id>:available`, `user:<id>:pending` — **liabilities** (what the platform owes each
  user)
- `deposit_wallets`, `treasury` — **assets** (crypto the platform actually holds)
- `external_world` — everything outside the system

Each event becomes a balanced pair of postings:

| Event | Debit | Credit | Meaning |
|---|---|---|---|
| Deposit confirmed | `deposit_wallets` (asset ↑) | `user:available` (liability ↑) | we hold coins and now owe the user |
| Payout hold | `user:available` | `user:pending` | reclassify within the user's liability |
| Payout settled | `user:pending` | `treasury` (asset ↓) | coins leave, debt extinguished |
| Payout failed | `user:pending` | `user:available` | reverse the hold |
| Sweep | `treasury` | `deposit_wallets` | move assets between our own accounts (never touches a user liability — which is exactly why a sweep does not change any user's balance) |
| Reorg rollback | `user:available` | `deposit_wallets` | un-credit a deposit that was reorged out |

The payoff is a **provable invariant**: at all times `total assets == total liabilities (+
equity)`, and every transaction's postings net to zero. Any balance can be *derived* by
summing its account's postings; the cached `Balance` becomes an optimization rather than the
truth. This is how Stripe, Modern Treasury, and ledger databases such as TigerBeetle model
money.

It was left out of the MVP only for scope: it requires an `Account` + `Posting` model,
posting rules per event, and either summing-on-read or carefully maintained running
balances. It is the recommended production evolution, not a rewrite needed to show the
lifecycle.

## Reconciliation invariant (implemented)

As a lightweight stand-in for the conservation guarantee that full double-entry would give
for free, the service exposes a **solvency reconciliation**:

`MoneyMovementService.reconcileBalances()` →

```jsonc
{
  "liabilities": { "available": "...", "pending": "...", "total": "..." }, // what we owe users
  "onChain":     { "depositWallets": "...", "treasury": "...", "total": "..." }, // what we hold
  "surplus": "...",   // onChain.total - liabilities.total (company float; negative = deficit)
  "solvent": true     // onChain.total >= liabilities.total
}
```

- **Liabilities** = Σ over users of (`available` + `pending`) — from the database.
- **On-chain holdings** = Σ of every user deposit-wallet token balance + the treasury token
  balance — read live from the chain.
- **Healthy invariant:** `onChain.total >= liabilities.total`. A positive `surplus` is
  company float; a negative `surplus` (`solvent: false`) is a deficit alarm worth paging on.

Exposed via:

- `GET /reconciliation` — on-demand report.
- `POST /reconciliation/async` — enqueue as a worker job (`reconcile_balances`) so an
  external scheduler/cron can run it periodically.

### Known caveat

The reading can be **transiently negative** while a payout is broadcast-but-not-yet-confirmed:
the on-chain transfer has already left the treasury, but the `pending` hold is still counted
as a liability until the receipt is observed. `reconcileTransactions()` settles those, after
which the books balance again. So `reconcileBalances()` is meant for scheduled checks and
incident response, not for gating individual requests. It is covered by a deterministic test
in `test/moneyMovement.int.ts` ("balance reconciliation") using a controllable chain stub.

## Summary

- Today: single-entry event log + cached balances — correct enough for the MVP lifecycle,
  but no enforced conservation.
- Production-correct: double-entry postings with an enforced `assets == liabilities`
  invariant.
- Bridge: `reconcileBalances()` continuously checks solvency (`assets >= liabilities`) so a
  drift or deficit is detected rather than silent.
