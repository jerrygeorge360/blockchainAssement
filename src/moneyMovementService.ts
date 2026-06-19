import { randomUUID } from "node:crypto";
import { BlockchainAdapter, ChainReceipt, ChainSubmission } from "./blockchain/blockchainAdapter";
import { AppConfig } from "./config";
import { SweepStrategy, ThresholdSweepStrategy } from "./domain/sweepStrategy";
import { TransactionStateMachine } from "./domain/transactionStateMachine";
import { MoneyMovementRepository } from "./store/moneyMovementRepository";
import { Balance, Payout, Sweep, User } from "./types";

export class MoneyMovementService {
  private queue = Promise.resolve();
  private treasuryQueue = Promise.resolve();

  constructor(
    private readonly config: AppConfig,
    private readonly store: MoneyMovementRepository,
    private readonly chain: BlockchainAdapter,
    private readonly sweepStrategy: SweepStrategy = new ThresholdSweepStrategy(),
    private readonly stateMachine = new TransactionStateMachine()
  ) {}

  async createUser(id: string = randomUUID()): Promise<User> {
    return this.serialized(async () => {
      const existing = await this.store.findUser(id);
      if (existing) {
        return existing;
      }

      const derivationIndex = await this.store.nextDerivationIndex();
      const depositAddress = this.chain.deriveDepositAddress(derivationIndex);
      return this.store.createUser(id, depositAddress, derivationIndex);
    });
  }

  async getUser(userId: string): Promise<User> {
    const user = await this.store.findUser(userId);
    if (!user) {
      throw new Error("USER_NOT_FOUND");
    }
    return user;
  }

  async getBalance(userId: string): Promise<Balance> {
    await this.getUser(userId);
    return this.store.getBalance(userId);
  }

  async syncDeposits(): Promise<{ syncedToBlock: number; deposits: number }> {
    return this.serialized(async () => {
      const users = await this.store.listUsers();
      const currentBlock = await this.chain.currentBlockNumber();
      const head = Math.max(0, currentBlock - this.config.DEPOSIT_CONFIRMATIONS);
      const lastDepositBlock = await this.store.getLastDepositBlock();
      // Start no earlier than the configured deposit-start block so we never scan from
      // genesis on a public network.
      const fromBlock = Math.max(lastDepositBlock + 1, this.config.DEPOSIT_START_BLOCK);

      if (fromBlock > head) {
        return { syncedToBlock: lastDepositBlock, deposits: 0 };
      }

      // Advance at most DEPOSIT_SCAN_RANGE blocks per run; the cursor resumes the rest on
      // the next sync. Keeps each request bounded and the work resumable.
      const syncedToBlock = Math.min(head, fromBlock + this.config.DEPOSIT_SCAN_RANGE - 1);

      const transfers = await this.chain.transfersTo(
        users.map((user) => user.depositAddress),
        fromBlock,
        syncedToBlock
      );

      let deposits = 0;
      for (const transfer of transfers) {
        const user = users.find((item) => item.depositAddress.toLowerCase() === transfer.to.toLowerCase());
        if (!user) {
          continue;
        }
        const created = await this.store.createDepositIfNew({
          ledgerId: `deposit:${transfer.transactionHash}:${transfer.index}`,
          userId: user.id,
          amount: transfer.value,
          txHash: transfer.transactionHash,
          logIndex: transfer.index,
          blockNumber: transfer.blockNumber,
          blockHash: transfer.blockHash,
          syncedToBlock
        });
        if (created) {
          deposits += 1;
        }
      }
      await this.store.updateDepositCursor(syncedToBlock);

      return { syncedToBlock, deposits };
    });
  }

  async createPayout(userId: string, toAddress: string, amount: bigint): Promise<Payout> {
    if (!this.chain.isAddress(toAddress)) {
      throw new Error("INVALID_ADDRESS");
    }
    if (amount <= 0n) {
      throw new Error("INVALID_AMOUNT");
    }

    const payout = await this.serialized(async () => {
      await this.getUser(userId);
      const liquidity = await this.getTreasuryLiquidity();
      if (BigInt(liquidity.availableForPayout) < amount) {
        throw new Error("TREASURY_LIQUIDITY_LOW");
      }
      const payoutId = randomUUID();
      return this.store.createPayoutHold({
        id: payoutId,
        userId,
        toAddress: this.chain.normalizeAddress(toAddress),
        amount
      });
    });

    let submission: ChainSubmission | undefined;
    try {
      // Serialize the broadcast so concurrent treasury transfers do not collide on
      // the same nonce. Retries reuse the reserved nonce, while confirmation waits overlap.
      submission = await this.treasurySend(async () => {
        const nonce = await this.chain.nextNonce(this.chain.treasuryAccount().address);
        return this.withSendRetries(() => this.chain.transferFromTreasury(payout.toAddress, amount, nonce));
      });
      this.stateMachine.assertTransition("pending", "broadcast");
      await this.store.markPayoutBroadcast(payout.id, submission.txHash, submission.nonce);
      return this.waitForPayout(payout.id, submission.txHash);
    } catch (error) {
      // Once a hash exists, an unknown confirmation result must keep the hold in place.
      // Refunding at this point could let the user spend funds after the chain transfer lands.
      if (submission) {
        const existing = await this.store.findPayout(payout.id);
        if (!existing?.txHash) {
          return this.store.markPayoutBroadcast(payout.id, submission.txHash, submission.nonce);
        }
        return existing;
      }
      this.stateMachine.assertTransition("pending", "failed");
      return this.store.markPayoutFailed(payout.id, error instanceof Error ? error.message : "UNKNOWN_ERROR");
    }
  }

  async sweep(userId?: string): Promise<Sweep[]> {
    const users = userId ? [await this.getUser(userId)] : await this.store.listUsers();
    const results: Sweep[] = [];

    for (const user of users) {
      const tokenBalance = await this.chain.tokenBalance(user.depositAddress);
      const nativeBalance = await this.chain.nativeBalance(user.depositAddress);
      const decision = this.sweepStrategy.decide({
        tokenBalance,
        nativeBalance,
        minTokenUnits: this.config.SWEEP_MIN_TOKEN_UNITS,
        gasReserveWei: this.config.SWEEP_GAS_RESERVE_WEI
      });

      if (decision.action === "skip" || decision.action === "fail") {
        this.stateMachine.assertTransition("pending", decision.status);
        results.push(await this.recordSweep(user, tokenBalance, decision.status, decision.reason));
        continue;
      }

      const sweep = await this.recordSweep(user, tokenBalance, "pending");
      let submission: ChainSubmission | undefined;
      try {
        const nonce = await this.chain.nextNonce(user.depositAddress);
        submission = await this.withSendRetries(
          () => this.chain.transferFromDeposit(user, this.config.TREASURY_ADDRESS, tokenBalance, nonce)
        );
        this.stateMachine.assertTransition("pending", "broadcast");
        await this.store.markSweepBroadcast(sweep.id, submission.txHash, submission.nonce);
        results.push(await this.waitForSweep(sweep.id, submission.txHash));
      } catch (error) {
        if (submission) {
          const existing = (await this.store.unsettledSweeps()).find((item) => item.id === sweep.id);
          results.push(existing?.txHash
            ? existing
            : await this.store.markSweepBroadcast(sweep.id, submission.txHash, submission.nonce));
        } else {
          this.stateMachine.assertTransition("pending", "failed");
          results.push(await this.store.markSweepFailed(sweep.id, error instanceof Error ? error.message : "UNKNOWN_ERROR"));
        }
      }
    }

    return results;
  }

  async getPayout(id: string): Promise<Payout> {
    const payout = await this.store.findPayout(id);
    if (!payout) {
      throw new Error("PAYOUT_NOT_FOUND");
    }
    return payout;
  }

  async reconcileTransactions(): Promise<{
    checked: number;
    confirmed: number;
    failed: number;
    stuck: number;
  }> {
    const payouts = await this.store.unsettledPayouts();
    const sweeps = await this.store.unsettledSweeps();
    const result = { checked: payouts.length + sweeps.length, confirmed: 0, failed: 0, stuck: 0 };
    const now = Date.now();

    for (const payout of payouts) {
      if (!payout.txHash) {
        if (now - Date.parse(payout.createdAt) >= this.config.TX_STUCK_AFTER_MS) {
          await this.store.markPayoutFailed(payout.id, "BROADCAST_NOT_RECORDED");
          result.failed += 1;
        }
        continue;
      }
      let receipt: ChainReceipt | null;
      try {
        receipt = await this.chain.transactionReceipt(payout.txHash);
      } catch {
        continue;
      }
      if (receipt?.status === "confirmed") {
        await this.store.markPayoutConfirmed(payout.id, payout.txHash);
        result.confirmed += 1;
      } else if (receipt?.status === "reverted") {
        await this.store.markPayoutFailed(payout.id, "CHAIN_TX_REVERTED");
        result.failed += 1;
      } else if (this.isStuck(payout.broadcastAt, payout.updatedAt) && payout.status !== "stuck") {
        await this.store.markPayoutStuck(payout.id, "TRANSACTION_STUCK");
        result.stuck += 1;
      }
    }

    for (const sweep of sweeps) {
      if (!sweep.txHash) {
        if (now - Date.parse(sweep.createdAt) >= this.config.TX_STUCK_AFTER_MS) {
          await this.store.markSweepFailed(sweep.id, "BROADCAST_NOT_RECORDED");
          result.failed += 1;
        }
        continue;
      }
      let receipt: ChainReceipt | null;
      try {
        receipt = await this.chain.transactionReceipt(sweep.txHash);
      } catch {
        continue;
      }
      if (receipt?.status === "confirmed") {
        await this.store.markSweepConfirmed(sweep.id, sweep.txHash);
        result.confirmed += 1;
      } else if (receipt?.status === "reverted") {
        await this.store.markSweepFailed(sweep.id, "CHAIN_TX_REVERTED");
        result.failed += 1;
      } else if (this.isStuck(sweep.broadcastAt, sweep.updatedAt) && sweep.status !== "stuck") {
        await this.store.markSweepStuck(sweep.id, "TRANSACTION_STUCK");
        result.stuck += 1;
      }
    }

    return result;
  }

  /**
   * Solvency reconciliation: compare what the platform owes users (internal liabilities)
   * against the tokens it actually controls on-chain (deposit wallets + treasury).
   *
   * Invariant for a healthy custodial system: on-chain holdings >= user liabilities. Any
   * surplus is company float; a negative surplus is a deficit alarm. Note this can read
   * transiently negative while a payout is broadcast-but-not-yet-confirmed (the chain
   * transfer has landed but the pending hold is still counted) — `reconcileTransactions`
   * settles those. Run this on a schedule / after incidents, not in the request hot path.
   */
  async reconcileBalances(): Promise<{
    liabilities: { available: string; pending: string; total: string };
    onChain: { depositWallets: string; treasury: string; total: string };
    surplus: string;
    solvent: boolean;
  }> {
    const users = await this.store.listUsers();
    const liabilities = await this.store.totalUserBalances();
    const totalLiabilities = liabilities.available + liabilities.pending;

    let depositWallets = 0n;
    for (const user of users) {
      depositWallets += await this.chain.tokenBalance(user.depositAddress);
    }
    const treasury = await this.chain.tokenBalance(this.config.TREASURY_ADDRESS);
    const onChainTotal = depositWallets + treasury;
    const surplus = onChainTotal - totalLiabilities;

    return {
      liabilities: {
        available: liabilities.available.toString(),
        pending: liabilities.pending.toString(),
        total: totalLiabilities.toString()
      },
      onChain: {
        depositWallets: depositWallets.toString(),
        treasury: treasury.toString(),
        total: onChainTotal.toString()
      },
      surplus: surplus.toString(),
      solvent: surplus >= 0n
    };
  }

  async getTreasuryLiquidity(): Promise<{
    treasuryAddress: string;
    tokenBalance: string;
    reserve: string;
    inFlightPayouts: string;
    availableForPayout: string;
  }> {
    const tokenBalance = await this.chain.tokenBalance(this.config.TREASURY_ADDRESS);
    const reserve = this.config.TREASURY_MIN_TOKEN_UNITS;
    // Held-but-unconfirmed payouts have not yet left the treasury on-chain, so the
    // raw token balance overstates what is actually spendable. Subtract them to stop
    // concurrent payouts from each passing the same liquidity check (TOCTOU).
    const inFlight = await this.store.sumInFlightPayouts();
    const afterReserve = tokenBalance > reserve ? tokenBalance - reserve : 0n;
    const availableForPayout = afterReserve > inFlight ? afterReserve - inFlight : 0n;
    return {
      treasuryAddress: this.config.TREASURY_ADDRESS,
      tokenBalance: tokenBalance.toString(),
      reserve: reserve.toString(),
      inFlightPayouts: inFlight.toString(),
      availableForPayout: availableForPayout.toString()
    };
  }

  async checkReorgs(depth = this.config.REORG_CHECK_DEPTH): Promise<{ checked: number; rolledBack: number }> {
    const currentBlock = await this.chain.currentBlockNumber();
    const fromBlock = Math.max(0, currentBlock - depth);
    const observations = await this.store.confirmedDepositObservations(fromBlock);
    let rolledBack = 0;
    let earliestRolledBackBlock: number | undefined;

    for (const observation of observations) {
      const blockHash = await this.chain.blockHash(observation.blockNumber);
      if (blockHash.toLowerCase() !== observation.blockHash.toLowerCase()) {
        const changed = await this.store.rollbackDepositObservation(observation.ledgerId, "BLOCK_HASH_MISMATCH");
        if (changed) {
          rolledBack += 1;
          if (earliestRolledBackBlock === undefined || observation.blockNumber < earliestRolledBackBlock) {
            earliestRolledBackBlock = observation.blockNumber;
          }
        }
      }
    }

    // Rewind the scan cursor once, to just before the earliest reorged block, so every
    // affected block is re-scanned on the next sync. Rewinding per-observation (as the
    // store used to) left the cursor at the highest reorged block and skipped lower ones.
    if (earliestRolledBackBlock !== undefined) {
      await this.store.updateDepositCursor(Math.max(0, earliestRolledBackBlock - 1));
    }

    return { checked: observations.length, rolledBack };
  }

  private recordSweep(
    user: User,
    amount: bigint,
    status: Sweep["status"],
    failureReason?: string
  ): Promise<Sweep> {
    const sweepId = randomUUID();
    return this.store.createSweep({
      id: sweepId,
      userId: user.id,
      fromAddress: user.depositAddress,
      toAddress: this.config.TREASURY_ADDRESS,
      amount,
      status,
      failureReason
    });
  }

  private async serialized<T>(work: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async treasurySend<T>(work: () => T | Promise<T>): Promise<T> {
    const run = this.treasuryQueue.then(work, work);
    this.treasuryQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async waitForPayout(id: string, txHash: string): Promise<Payout> {
    try {
      await this.chain.waitForSuccess(txHash, 1, this.config.TX_CONFIRMATION_TIMEOUT_MS);
      this.stateMachine.assertTransition("broadcast", "confirmed");
      return this.store.markPayoutConfirmed(id, txHash);
    } catch {
      const receipt = await this.chain.transactionReceipt(txHash).catch(() => null);
      if (receipt?.status === "confirmed") {
        return this.store.markPayoutConfirmed(id, txHash);
      }
      if (receipt?.status === "reverted") {
        return this.store.markPayoutFailed(id, "CHAIN_TX_REVERTED");
      }
      return (await this.store.findPayout(id))!;
    }
  }

  private async waitForSweep(id: string, txHash: string): Promise<Sweep> {
    try {
      await this.chain.waitForSuccess(txHash, 1, this.config.TX_CONFIRMATION_TIMEOUT_MS);
      this.stateMachine.assertTransition("broadcast", "confirmed");
      return this.store.markSweepConfirmed(id, txHash);
    } catch {
      const receipt = await this.chain.transactionReceipt(txHash).catch(() => null);
      if (receipt?.status === "confirmed") {
        return this.store.markSweepConfirmed(id, txHash);
      }
      if (receipt?.status === "reverted") {
        return this.store.markSweepFailed(id, "CHAIN_TX_REVERTED");
      }
      return (await this.store.unsettledSweeps()).find((item) => item.id === id)!;
    }
  }

  private async withSendRetries<T>(work: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.config.CHAIN_SEND_MAX_ATTEMPTS; attempt += 1) {
      try {
        return await work();
      } catch (error) {
        lastError = error;
        if (attempt < this.config.CHAIN_SEND_MAX_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, 250 * 2 ** (attempt - 1))));
        }
      }
    }
    throw lastError;
  }

  private isStuck(broadcastAt: string | undefined, updatedAt: string): boolean {
    return Date.now() - Date.parse(broadcastAt ?? updatedAt) >= this.config.TX_STUCK_AFTER_MS;
  }
}
