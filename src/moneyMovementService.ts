import { randomUUID } from "node:crypto";
import { BlockchainAdapter } from "./blockchain/blockchainAdapter";
import { AppConfig } from "./config";
import { SweepStrategy, ThresholdSweepStrategy } from "./domain/sweepStrategy";
import { TransactionStateMachine, TransactionStatus } from "./domain/transactionStateMachine";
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
      const syncedToBlock = Math.max(0, currentBlock - this.config.DEPOSIT_CONFIRMATIONS);
      const lastDepositBlock = await this.store.getLastDepositBlock();
      const fromBlock = lastDepositBlock + 1;

      if (fromBlock > syncedToBlock) {
        return { syncedToBlock: lastDepositBlock, deposits: 0 };
      }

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

    let payoutState: TransactionStatus = "pending";
    try {
      this.stateMachine.assertTransition(payoutState, "broadcast");
      payoutState = "broadcast";
      // Serialize the broadcast so concurrent treasury transfers do not collide on
      // the same nonce. Confirmation waits are allowed to overlap.
      const txHash = await this.treasurySend(() => this.chain.transferFromTreasury(payout.toAddress, amount));
      await this.chain.waitForSuccess(txHash, 1);
      this.stateMachine.assertTransition(payoutState, "confirmed");
      return this.store.markPayoutConfirmed(payout.id, txHash);
    } catch (error) {
      this.stateMachine.assertTransition(payoutState, "failed");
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
      let sweepState: TransactionStatus = "pending";
      try {
        this.stateMachine.assertTransition(sweepState, "broadcast");
        sweepState = "broadcast";
        const txHash = await this.chain.transferFromDeposit(user, this.config.TREASURY_ADDRESS, tokenBalance);
        await this.chain.waitForSuccess(txHash, 1);
        this.stateMachine.assertTransition(sweepState, "confirmed");
        results.push(await this.store.markSweepConfirmed(sweep.id, txHash));
      } catch (error) {
        this.stateMachine.assertTransition(sweepState, "failed");
        results.push(await this.store.markSweepFailed(sweep.id, error instanceof Error ? error.message : "UNKNOWN_ERROR"));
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
}
