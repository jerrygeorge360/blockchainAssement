import express, { NextFunction, Request, Response } from "express";
import path from "node:path";
import pinoHttp from "pino-http";
import { z } from "zod";
import { AppConfig } from "./config";
import { DeploymentService } from "./deploymentService";
import { MoneyMovementService } from "./moneyMovementService";
import { WorkerQueue } from "./workerQueue";

const userSchema = z.object({
  id: z.string().min(1).optional()
});

const payoutSchema = z.object({
  userId: z.string().min(1),
  toAddress: z.string().min(42),
  amount: z.coerce.bigint()
});

const sweepSchema = z.object({
  userId: z.string().min(1).optional()
});

const reorgSchema = z.object({
  depth: z.coerce.number().int().positive().optional()
});

const monitorSchema = z.object({
  address: z.string().optional()
});

const mintSchema = z.object({
  address: z.string().optional(),
  to: z.string().min(42),
  amount: z.string().regex(/^\d+(\.\d+)?$/)
});

export function createApp(
  service: MoneyMovementService,
  deployments?: DeploymentService,
  config?: Pick<AppConfig, "ADMIN_API_KEY" | "API_KEY" | "RATE_LIMIT_WINDOW_MS" | "RATE_LIMIT_MAX">,
  worker?: WorkerQueue
): express.Express {
  const app = express();
  app.use(express.json());
  app.use(pinoHttp({ level: process.env.LOG_LEVEL ?? "info" }));
  app.use("/dashboard", express.static(path.resolve(process.cwd(), "public")));
  app.use(rateLimit(config?.RATE_LIMIT_WINDOW_MS ?? 60_000, config?.RATE_LIMIT_MAX ?? 120));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use(requireApiKey(config?.API_KEY, config?.ADMIN_API_KEY));

  app.post("/users", asyncHandler(async (req, res) => {
    const body = userSchema.parse(req.body);
    res.status(201).json(await service.createUser(body.id));
  }));

  app.get("/users/:id/deposit-address", asyncHandler(async (req, res) => {
    const user = await service.getUser(req.params.id);
    res.json({ userId: user.id, address: user.depositAddress });
  }));

  app.get("/users/:id/balance", asyncHandler(async (req, res) => {
    res.json(await service.getBalance(req.params.id));
  }));

  app.post("/sync/deposits", asyncHandler(async (_req, res) => {
    res.json(await service.syncDeposits());
  }));

  app.post("/sync/deposits/async", asyncHandler(async (_req, res) => {
    if (!worker) {
      throw new Error("WORKER_QUEUE_DISABLED");
    }
    res.status(202).json(await worker.enqueue("sync_deposits"));
  }));

  app.post("/sync/reorg-check", asyncHandler(async (req, res) => {
    const body = reorgSchema.parse(req.body);
    res.json(await service.checkReorgs(body.depth));
  }));

  app.post("/sync/reorg-check/async", asyncHandler(async (req, res) => {
    if (!worker) {
      throw new Error("WORKER_QUEUE_DISABLED");
    }
    const body = reorgSchema.parse(req.body);
    res.status(202).json(await worker.enqueue("reorg_check", { depth: body.depth }));
  }));

  app.post("/sync/transactions", asyncHandler(async (_req, res) => {
    res.json(await service.reconcileTransactions());
  }));

  app.post("/sync/transactions/async", asyncHandler(async (_req, res) => {
    if (!worker) {
      throw new Error("WORKER_QUEUE_DISABLED");
    }
    res.status(202).json(await worker.enqueue("reconcile_transactions"));
  }));

  app.post("/payouts", asyncHandler(async (req, res) => {
    const body = payoutSchema.parse(req.body);
    res.status(201).json(await service.createPayout(body.userId, body.toAddress, body.amount));
  }));

  app.post("/payouts/async", asyncHandler(async (req, res) => {
    if (!worker) {
      throw new Error("WORKER_QUEUE_DISABLED");
    }
    const body = payoutSchema.parse(req.body);
    res.status(202).json(await worker.enqueue("payout", {
      userId: body.userId,
      toAddress: body.toAddress,
      amount: body.amount.toString()
    }));
  }));

  app.get("/payouts/:id", asyncHandler(async (req, res) => {
    res.json(await service.getPayout(req.params.id));
  }));

  app.post("/sweeps", asyncHandler(async (req, res) => {
    const body = sweepSchema.parse(req.body);
    res.status(201).json(await service.sweep(body.userId));
  }));

  app.post("/sweeps/async", asyncHandler(async (req, res) => {
    if (!worker) {
      throw new Error("WORKER_QUEUE_DISABLED");
    }
    const body = sweepSchema.parse(req.body);
    res.status(202).json(await worker.enqueue("sweep", { userId: body.userId }));
  }));

  app.get("/treasury/liquidity", asyncHandler(async (_req, res) => {
    res.json(await service.getTreasuryLiquidity());
  }));

  app.get("/reconciliation", asyncHandler(async (_req, res) => {
    res.json(await service.reconcileBalances());
  }));

  app.post("/reconciliation/async", asyncHandler(async (_req, res) => {
    if (!worker) {
      throw new Error("WORKER_QUEUE_DISABLED");
    }
    res.status(202).json(await worker.enqueue("reconcile_balances"));
  }));

  app.get("/jobs", asyncHandler(async (_req, res) => {
    if (!worker) {
      throw new Error("WORKER_QUEUE_DISABLED");
    }
    res.json(await worker.listJobs());
  }));

  app.get("/jobs/:id", asyncHandler(async (req, res) => {
    if (!worker) {
      throw new Error("WORKER_QUEUE_DISABLED");
    }
    const job = await worker.getJob(req.params.id);
    if (!job) {
      throw new Error("JOB_NOT_FOUND");
    }
    res.json(job);
  }));

  app.use("/admin", requireAdmin(config?.ADMIN_API_KEY));

  app.post("/admin/contracts/mock-usdc/deploy", asyncHandler(async (_req, res) => {
    if (!deployments) {
      throw new Error("DEPLOYMENT_SERVICE_DISABLED");
    }
    res.status(201).json(await deployments.deployMockUSDC());
  }));

  app.post("/admin/contracts/mock-usdc/mint", asyncHandler(async (req, res) => {
    if (!deployments) {
      throw new Error("DEPLOYMENT_SERVICE_DISABLED");
    }
    const body = mintSchema.parse(req.body);
    res.status(201).json(await deployments.mintMockUSDC(body.to, body.amount, body.address));
  }));

  app.get("/admin/contracts/deployments", asyncHandler(async (_req, res) => {
    if (!deployments) {
      throw new Error("DEPLOYMENT_SERVICE_DISABLED");
    }
    res.json(await deployments.listDeployments());
  }));

  app.get("/admin/contracts/monitor", asyncHandler(async (req, res) => {
    if (!deployments) {
      throw new Error("DEPLOYMENT_SERVICE_DISABLED");
    }
    const query = monitorSchema.parse(req.query);
    res.json(await deployments.monitor(query.address));
  }));

  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    const status = statusFor(error);
    res.status(status).json({ error: error.message, status });
  });

  return app;
}

function asyncHandler(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

function requireAdmin(adminApiKey: string | undefined) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!adminApiKey) {
      return next();
    }

    if (req.header("x-admin-api-key") !== adminApiKey) {
      res.status(401).json({ error: "UNAUTHORIZED", status: 401 });
      return;
    }

    next();
  };
}

function requireApiKey(apiKey: string | undefined, adminApiKey: string | undefined) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!apiKey) {
      return next();
    }

    const providedApiKey = req.header("x-api-key");
    const providedAdminKey = req.header("x-admin-api-key");
    const validApiKey = providedApiKey === apiKey;
    const validAdminKey = Boolean(adminApiKey && providedAdminKey === adminApiKey);

    if (!validApiKey && !validAdminKey) {
      res.status(401).json({ error: "UNAUTHORIZED", status: 401 });
      return;
    }

    next();
  };
}

function rateLimit(windowMs: number, maxRequests: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }

    bucket.count += 1;
    if (bucket.count > maxRequests) {
      res.status(429).json({ error: "RATE_LIMITED", status: 429 });
      return;
    }

    next();
  };
}

function statusFor(error: Error): number {
  if (error instanceof z.ZodError) {
    return 400;
  }
  if (error.message.includes("NOT_FOUND")) {
    return 404;
  }
  if ([
    "INSUFFICIENT_BALANCE",
    "INVALID_AMOUNT",
    "INVALID_ADDRESS",
    "USER_NOT_FOUND",
    "TREASURY_LIQUIDITY_LOW"
  ].includes(error.message)) {
    return 400;
  }
  if (error.message.includes("ARTIFACT") || error.message.includes("BYTECODE")) {
    return 400;
  }
  return 500;
}
