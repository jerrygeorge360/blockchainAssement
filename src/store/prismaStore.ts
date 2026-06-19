import { Prisma, PrismaClient } from "@prisma/client";
import { Balance, ContractDeployment, Job, Payout, Sweep, User } from "../types";
import { MoneyMovementRepository } from "./moneyMovementRepository";

const cursorName = "erc20-deposits";

type DbUser = {
  id: string;
  depositAddress: string;
  derivationIndex: number;
  createdAt: Date;
};

type DbBalance = {
  userId: string;
  available: string;
  pending: string;
  updatedAt: Date;
};

type DbPayout = {
  id: string;
  userId: string;
  toAddress: string;
  amount: string;
  status: string;
  txHash: string | null;
  nonce: string | null;
  broadcastAt: Date | null;
  failureReason: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type DbSweep = {
  id: string;
  userId: string;
  fromAddress: string;
  toAddress: string;
  amount: string;
  status: string;
  txHash: string | null;
  nonce: string | null;
  broadcastAt: Date | null;
  failureReason: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type DbContractDeployment = {
  id: string;
  name: string;
  address: string;
  chainId: number;
  txHash: string;
  deployerAddress: string;
  blockNumber: string;
  status: string;
  createdAt: Date;
};

type DbJob = {
  id: string;
  type: string;
  payload: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  result: string | null;
  runAt: Date;
  lockedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export class PrismaStore implements MoneyMovementRepository {
  constructor(readonly prisma = new PrismaClient()) {}

  private async serializable<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.prisma.$transaction(work, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable
        });
      } catch (error) {
        const shouldRetry =
          error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034" && attempt < 4;
        if (!shouldRetry) {
          throw error;
        }
      }
    }
  }

  async close(): Promise<void> {
    await this.prisma.$disconnect();
  }

  async findUser(userId: string): Promise<User | null> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    return user ? toUser(user) : null;
  }

  async listUsers(): Promise<User[]> {
    const users = await this.prisma.user.findMany({ orderBy: { derivationIndex: "asc" } });
    return users.map(toUser);
  }

  async createUser(id: string, depositAddress: string, derivationIndex: number): Promise<User> {
    const existing = await this.findUser(id);
    if (existing) {
      return existing;
    }

    const user = await this.prisma.$transaction(async (tx) => {
      const existingIndex = await tx.user.findUnique({ where: { derivationIndex } });
      if (existingIndex) {
        throw new Error("DERIVATION_INDEX_ALREADY_USED");
      }
      return tx.user.create({
        data: {
          id,
          depositAddress,
          derivationIndex,
          balance: {
            create: {
              available: "0",
              pending: "0"
            }
          }
        }
      });
    });

    return toUser(user);
  }

  async nextDerivationIndex(): Promise<number> {
    const lastUser = await this.prisma.user.findFirst({ orderBy: { derivationIndex: "desc" } });
    return (lastUser?.derivationIndex ?? 0) + 1;
  }

  async getBalance(userId: string): Promise<Balance> {
    const balance = await this.prisma.balance.upsert({
      where: { userId },
      update: {},
      create: {
        userId,
        available: "0",
        pending: "0"
      }
    });
    return toBalance(balance);
  }

  async totalUserBalances(): Promise<{ available: bigint; pending: bigint }> {
    // Amounts are stored as decimal strings, so they are summed with BigInt in code
    // rather than with a SQL aggregate.
    const balances = await this.prisma.balance.findMany({
      select: { available: true, pending: true }
    });
    return balances.reduce(
      (totals, balance) => ({
        available: totals.available + BigInt(balance.available),
        pending: totals.pending + BigInt(balance.pending)
      }),
      { available: 0n, pending: 0n }
    );
  }

  async getLastDepositBlock(): Promise<number> {
    const cursor = await this.prisma.chainCursor.upsert({
      where: { name: cursorName },
      update: {},
      create: { name: cursorName, lastDepositBlock: 0 }
    });
    return cursor.lastDepositBlock;
  }

  async createDepositIfNew(params: {
    ledgerId: string;
    userId: string;
    amount: bigint;
    txHash: string;
    logIndex: number;
    blockNumber: number;
    blockHash: string;
    syncedToBlock: number;
  }): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.ledgerEntry.findUnique({ where: { id: params.ledgerId } });
      if (existing) {
        await tx.chainCursor.upsert({
          where: { name: cursorName },
          update: { lastDepositBlock: params.syncedToBlock },
          create: { name: cursorName, lastDepositBlock: params.syncedToBlock }
        });
        return false;
      }

      const balance = await tx.balance.findUniqueOrThrow({ where: { userId: params.userId } });
      await tx.balance.update({
        where: { userId: params.userId },
        data: {
          available: (BigInt(balance.available) + params.amount).toString()
        }
      });
      await tx.ledgerEntry.create({
        data: {
          id: params.ledgerId,
          userId: params.userId,
          type: "deposit",
          amount: params.amount.toString(),
          txHash: params.txHash,
          status: "confirmed"
        }
      });
      await tx.depositObservation.create({
        data: {
          id: params.ledgerId,
          ledgerId: params.ledgerId,
          userId: params.userId,
          txHash: params.txHash,
          logIndex: params.logIndex,
          blockNumber: params.blockNumber,
          blockHash: params.blockHash,
          amount: params.amount.toString(),
          status: "confirmed"
        }
      });
      await tx.chainCursor.upsert({
        where: { name: cursorName },
        update: { lastDepositBlock: params.syncedToBlock },
        create: { name: cursorName, lastDepositBlock: params.syncedToBlock }
      });
      return true;
    });
  }

  async updateDepositCursor(syncedToBlock: number): Promise<void> {
    await this.prisma.chainCursor.upsert({
      where: { name: cursorName },
      update: { lastDepositBlock: syncedToBlock },
      create: { name: cursorName, lastDepositBlock: syncedToBlock }
    });
  }

  async createPayoutHold(params: {
    id: string;
    userId: string;
    toAddress: string;
    amount: bigint;
  }): Promise<Payout> {
    const payout = await this.serializable(async (tx) => {
      const balance = await tx.balance.findUniqueOrThrow({ where: { userId: params.userId } });
      if (BigInt(balance.available) < params.amount) {
        throw new Error("INSUFFICIENT_BALANCE");
      }
      await tx.balance.update({
        where: { userId: params.userId },
        data: {
          available: (BigInt(balance.available) - params.amount).toString(),
          pending: (BigInt(balance.pending) + params.amount).toString()
        }
      });
      await tx.ledgerEntry.create({
        data: {
          id: `payout-hold:${params.id}`,
          userId: params.userId,
          type: "payout_hold",
          amount: params.amount.toString(),
          status: "pending"
        }
      });
      return tx.payout.create({
        data: {
          id: params.id,
          userId: params.userId,
          toAddress: params.toAddress,
          amount: params.amount.toString(),
          status: "pending"
        }
      });
    });
    return toPayout(payout);
  }

  async markPayoutBroadcast(id: string, txHash: string, nonce: number): Promise<Payout> {
    const payout = await this.prisma.payout.update({
      where: { id },
      data: {
        status: "broadcast",
        txHash,
        nonce: nonce.toString(),
        broadcastAt: new Date(),
        failureReason: null
      }
    });
    return toPayout(payout);
  }

  async markPayoutStuck(id: string, reason: string): Promise<Payout> {
    const payout = await this.prisma.payout.update({
      where: { id },
      data: { status: "stuck", failureReason: reason }
    });
    return toPayout(payout);
  }

  async rollbackDepositObservation(ledgerId: string, reason: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const observation = await tx.depositObservation.findUnique({ where: { ledgerId } });
      if (!observation || observation.status !== "confirmed") {
        return false;
      }

      const balance = await tx.balance.findUniqueOrThrow({ where: { userId: observation.userId } });
      await tx.balance.update({
        where: { userId: observation.userId },
        data: {
          available: (BigInt(balance.available) - BigInt(observation.amount)).toString()
        }
      });
      await tx.depositObservation.update({
        where: { ledgerId },
        data: { status: "reorged" }
      });
      await tx.ledgerEntry.update({
        where: { id: ledgerId },
        data: { status: "failed" }
      });
      await tx.ledgerEntry.create({
        data: {
          id: `reorg-rollback:${ledgerId}`,
          userId: observation.userId,
          type: "deposit_reorg_rollback",
          amount: observation.amount,
          txHash: observation.txHash,
          status: "confirmed"
        }
      });
      // Cursor rewind is owned by checkReorgs, which rewinds once to the earliest
      // reorged block after all rollbacks in a pass are applied.
      void reason;
      return true;
    });
  }

  async confirmedDepositObservations(fromBlock: number): Promise<Array<{
    ledgerId: string;
    blockNumber: number;
    blockHash: string;
  }>> {
    return this.prisma.depositObservation.findMany({
      where: {
        status: "confirmed",
        blockNumber: { gte: fromBlock }
      },
      select: {
        ledgerId: true,
        blockNumber: true,
        blockHash: true
      },
      orderBy: { blockNumber: "asc" }
    });
  }

  async markPayoutConfirmed(id: string, txHash: string): Promise<Payout> {
    const payout = await this.serializable(async (tx) => {
      const existing = await tx.payout.findUniqueOrThrow({ where: { id } });
      if (existing.status === "confirmed" || existing.status === "failed") {
        return existing;
      }
      const balance = await tx.balance.findUniqueOrThrow({ where: { userId: existing.userId } });
      await tx.balance.update({
        where: { userId: existing.userId },
        data: {
          pending: (BigInt(balance.pending) - BigInt(existing.amount)).toString()
        }
      });
      await tx.ledgerEntry.create({
        data: {
          id: `payout-release:${id}`,
          userId: existing.userId,
          type: "payout_release",
          amount: existing.amount,
          txHash,
          status: "confirmed"
        }
      });
      return tx.payout.update({
        where: { id },
        data: {
          status: "confirmed",
          txHash,
          failureReason: null
        }
      });
    });
    return toPayout(payout);
  }

  async markPayoutFailed(id: string, reason: string): Promise<Payout> {
    const payout = await this.serializable(async (tx) => {
      const existing = await tx.payout.findUniqueOrThrow({ where: { id } });
      if (existing.status === "failed" || existing.status === "confirmed") {
        return existing;
      }
      const balance = await tx.balance.findUniqueOrThrow({ where: { userId: existing.userId } });
      await tx.balance.update({
        where: { userId: existing.userId },
        data: {
          available: (BigInt(balance.available) + BigInt(existing.amount)).toString(),
          pending: (BigInt(balance.pending) - BigInt(existing.amount)).toString()
        }
      });
      await tx.ledgerEntry.create({
        data: {
          id: `payout-release:${id}`,
          userId: existing.userId,
          type: "payout_release",
          amount: existing.amount,
          status: "failed"
        }
      });
      return tx.payout.update({
        where: { id },
        data: {
          status: "failed",
          failureReason: reason
        }
      });
    });
    return toPayout(payout);
  }

  async findPayout(id: string): Promise<Payout | null> {
    const payout = await this.prisma.payout.findUnique({ where: { id } });
    return payout ? toPayout(payout) : null;
  }

  async unsettledPayouts(): Promise<Payout[]> {
    const payouts = await this.prisma.payout.findMany({
      where: { status: { in: ["pending", "broadcast", "stuck"] } },
      orderBy: { createdAt: "asc" }
    });
    return payouts.map(toPayout);
  }

  async sumInFlightPayouts(): Promise<bigint> {
    const inFlight = await this.prisma.payout.findMany({
      where: { status: { in: ["pending", "broadcast", "stuck"] } },
      select: { amount: true }
    });
    return inFlight.reduce((sum, payout) => sum + BigInt(payout.amount), 0n);
  }

  async createSweep(params: {
    id: string;
    userId: string;
    fromAddress: string;
    toAddress: string;
    amount: bigint;
    status: Sweep["status"];
    failureReason?: string;
  }): Promise<Sweep> {
    const sweep = await this.prisma.sweep.create({
      data: {
        id: params.id,
        userId: params.userId,
        fromAddress: params.fromAddress,
        toAddress: params.toAddress,
        amount: params.amount.toString(),
        status: params.status,
        failureReason: params.failureReason
      }
    });
    return toSweep(sweep);
  }

  async markSweepBroadcast(id: string, txHash: string, nonce: number): Promise<Sweep> {
    const sweep = await this.prisma.sweep.update({
      where: { id },
      data: {
        status: "broadcast",
        txHash,
        nonce: nonce.toString(),
        broadcastAt: new Date(),
        failureReason: null
      }
    });
    return toSweep(sweep);
  }

  async markSweepStuck(id: string, reason: string): Promise<Sweep> {
    const sweep = await this.prisma.sweep.update({
      where: { id },
      data: { status: "stuck", failureReason: reason }
    });
    return toSweep(sweep);
  }

  async markSweepConfirmed(id: string, txHash: string): Promise<Sweep> {
    const sweep = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.sweep.findUniqueOrThrow({ where: { id } });
      if (existing.status === "confirmed" || existing.status === "failed") {
        return existing;
      }
      await tx.ledgerEntry.create({
        data: {
          id: `sweep:${id}`,
          userId: existing.userId,
          type: "sweep",
          amount: existing.amount,
          txHash,
          status: "confirmed"
        }
      });
      return tx.sweep.update({
        where: { id },
        data: {
          status: "confirmed",
          txHash,
          failureReason: null
        }
      });
    });
    return toSweep(sweep);
  }

  async markSweepFailed(id: string, reason: string): Promise<Sweep> {
    const existing = await this.prisma.sweep.findUniqueOrThrow({ where: { id } });
    if (existing.status === "confirmed" || existing.status === "failed") {
      return toSweep(existing);
    }
    const sweep = await this.prisma.sweep.update({
      where: { id },
      data: { status: "failed", failureReason: reason }
    });
    return toSweep(sweep);
  }

  async unsettledSweeps(): Promise<Sweep[]> {
    const sweeps = await this.prisma.sweep.findMany({
      where: { status: { in: ["pending", "broadcast", "stuck"] } },
      orderBy: { createdAt: "asc" }
    });
    return sweeps.map(toSweep);
  }

  async reset(): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.job.deleteMany(),
      this.prisma.contractDeployment.deleteMany(),
      this.prisma.depositObservation.deleteMany(),
      this.prisma.ledgerEntry.deleteMany(),
      this.prisma.payout.deleteMany(),
      this.prisma.sweep.deleteMany(),
      this.prisma.balance.deleteMany(),
      this.prisma.user.deleteMany(),
      this.prisma.chainCursor.deleteMany()
    ]);
  }

  async createContractDeployment(params: {
    id: string;
    name: string;
    address: string;
    chainId: number;
    txHash: string;
    deployerAddress: string;
    blockNumber: string;
    status: ContractDeployment["status"];
  }): Promise<ContractDeployment> {
    const deployment = await this.prisma.contractDeployment.create({
      data: params
    });
    return toContractDeployment(deployment);
  }

  async listContractDeployments(): Promise<ContractDeployment[]> {
    const deployments = await this.prisma.contractDeployment.findMany({
      orderBy: { createdAt: "desc" }
    });
    return deployments.map(toContractDeployment);
  }

  async latestContractDeployment(name: string, chainId: number): Promise<ContractDeployment | null> {
    const deployment = await this.prisma.contractDeployment.findFirst({
      where: { name, chainId },
      orderBy: { createdAt: "desc" }
    });
    return deployment ? toContractDeployment(deployment) : null;
  }

  async enqueueJob(params: {
    id: string;
    type: string;
    payload: unknown;
    runAt?: Date;
    maxAttempts?: number;
  }): Promise<Job> {
    const job = await this.prisma.job.create({
      data: {
        id: params.id,
        type: params.type,
        payload: JSON.stringify(params.payload ?? {}),
        status: "queued",
        runAt: params.runAt ?? new Date(),
        maxAttempts: params.maxAttempts ?? 3
      }
    });
    return toJob(job);
  }

  async listJobs(limit = 50): Promise<Job[]> {
    const jobs = await this.prisma.job.findMany({
      orderBy: { createdAt: "desc" },
      take: limit
    });
    return jobs.map(toJob);
  }

  async findJob(id: string): Promise<Job | null> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    return job ? toJob(job) : null;
  }

  async claimNextJob(): Promise<Job | null> {
    const now = new Date();
    const candidate = await this.prisma.job.findFirst({
      where: {
        status: "queued",
        runAt: { lte: now }
      },
      orderBy: { createdAt: "asc" }
    });
    if (!candidate) {
      return null;
    }

    const updated = await this.prisma.job.updateMany({
      where: {
        id: candidate.id,
        status: "queued"
      },
      data: {
        status: "running",
        lockedAt: now,
        attempts: { increment: 1 }
      }
    });
    if (updated.count !== 1) {
      return null;
    }

    return this.findJob(candidate.id);
  }

  async markJobSucceeded(id: string, result: unknown): Promise<Job> {
    const job = await this.prisma.job.update({
      where: { id },
      data: {
        status: "succeeded",
        result: JSON.stringify(result ?? {}),
        lockedAt: null
      }
    });
    return toJob(job);
  }

  async markJobFailed(id: string, error: string): Promise<Job> {
    const existing = await this.prisma.job.findUniqueOrThrow({ where: { id } });
    const shouldRetry = existing.attempts < existing.maxAttempts;
    const job = await this.prisma.job.update({
      where: { id },
      data: {
        status: shouldRetry ? "queued" : "failed",
        lastError: error,
        lockedAt: null,
        runAt: new Date(Date.now() + Math.min(30_000, 1_000 * 2 ** existing.attempts))
      }
    });
    return toJob(job);
  }
}

function toUser(user: DbUser): User {
  return {
    id: user.id,
    depositAddress: user.depositAddress,
    derivationIndex: user.derivationIndex,
    createdAt: user.createdAt.toISOString()
  };
}

function toBalance(balance: DbBalance): Balance {
  return {
    userId: balance.userId,
    available: balance.available,
    pending: balance.pending,
    updatedAt: balance.updatedAt.toISOString()
  };
}

function toPayout(payout: DbPayout): Payout {
  return {
    id: payout.id,
    userId: payout.userId,
    toAddress: payout.toAddress,
    amount: payout.amount,
    status: payout.status as Payout["status"],
    txHash: payout.txHash ?? undefined,
    nonce: payout.nonce ?? undefined,
    broadcastAt: payout.broadcastAt?.toISOString(),
    failureReason: payout.failureReason ?? undefined,
    createdAt: payout.createdAt.toISOString(),
    updatedAt: payout.updatedAt.toISOString()
  };
}

function toSweep(sweep: DbSweep): Sweep {
  return {
    id: sweep.id,
    userId: sweep.userId,
    fromAddress: sweep.fromAddress,
    toAddress: sweep.toAddress,
    amount: sweep.amount,
    status: sweep.status as Sweep["status"],
    txHash: sweep.txHash ?? undefined,
    nonce: sweep.nonce ?? undefined,
    broadcastAt: sweep.broadcastAt?.toISOString(),
    failureReason: sweep.failureReason ?? undefined,
    createdAt: sweep.createdAt.toISOString(),
    updatedAt: sweep.updatedAt.toISOString()
  };
}

function toContractDeployment(deployment: DbContractDeployment): ContractDeployment {
  return {
    id: deployment.id,
    name: deployment.name,
    address: deployment.address,
    chainId: deployment.chainId,
    txHash: deployment.txHash,
    deployerAddress: deployment.deployerAddress,
    blockNumber: deployment.blockNumber,
    status: deployment.status as ContractDeployment["status"],
    createdAt: deployment.createdAt.toISOString()
  };
}

function toJob(job: DbJob): Job {
  return {
    id: job.id,
    type: job.type,
    payload: job.payload,
    status: job.status as Job["status"],
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    lastError: job.lastError ?? undefined,
    result: job.result ?? undefined,
    runAt: job.runAt.toISOString(),
    lockedAt: job.lockedAt?.toISOString(),
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString()
  };
}
