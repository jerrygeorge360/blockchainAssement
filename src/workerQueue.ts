import { randomUUID } from "node:crypto";
import pino from "pino";
import { MoneyMovementService } from "./moneyMovementService";
import { MoneyMovementRepository } from "./store/moneyMovementRepository";
import { Job } from "./types";

type JobPayload = {
  userId?: string;
  toAddress?: string;
  amount?: string;
  depth?: number;
};

export class WorkerQueue {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private readonly logger = pino({ name: "worker-queue" });

  constructor(
    private readonly store: MoneyMovementRepository,
    private readonly service: MoneyMovementService,
    private readonly pollMs: number
  ) {}

  enqueue(type: string, payload: JobPayload = {}): Promise<Job> {
    return this.store.enqueueJob({
      id: randomUUID(),
      type,
      payload
    });
  }

  listJobs(): Promise<Job[]> {
    return this.store.listJobs();
  }

  getJob(id: string): Promise<Job | null> {
    return this.store.findJob(id);
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      this.drainOnce().catch((error) => {
        this.logger.error({ error }, "worker drain failed");
      });
    }, this.pollMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async drainOnce(): Promise<void> {
    if (this.running) {
      return;
    }

    this.running = true;
    try {
      try {
        await this.service.reconcileTransactions();
      } catch (error) {
        this.logger.warn({ error }, "transaction reconciliation failed");
      }
      let job = await this.store.claimNextJob();
      while (job) {
        await this.process(job);
        job = await this.store.claimNextJob();
      }
    } finally {
      this.running = false;
    }
  }

  private async process(job: Job): Promise<void> {
    try {
      const payload = JSON.parse(job.payload || "{}") as JobPayload;
      const result = await this.execute(job.type, payload);
      await this.store.markJobSucceeded(job.id, result);
    } catch (error) {
      await this.store.markJobFailed(job.id, error instanceof Error ? error.message : "UNKNOWN_ERROR");
    }
  }

  private async execute(type: string, payload: JobPayload): Promise<unknown> {
    switch (type) {
      case "sync_deposits":
        return this.service.syncDeposits();
      case "payout":
        if (!payload.userId || !payload.toAddress || !payload.amount) {
          throw new Error("INVALID_JOB_PAYLOAD");
        }
        return this.service.createPayout(payload.userId, payload.toAddress, BigInt(payload.amount));
      case "sweep":
        return this.service.sweep(payload.userId);
      case "reorg_check":
        return this.service.checkReorgs(payload.depth);
      case "reconcile_transactions":
        return this.service.reconcileTransactions();
      case "reconcile_balances":
        return this.service.reconcileBalances();
      default:
        throw new Error(`UNKNOWN_JOB_TYPE:${type}`);
    }
  }
}
