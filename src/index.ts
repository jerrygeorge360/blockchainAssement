import pino from "pino";
import { getAddress } from "viem";
import { createApp } from "./app";
import { EvmViemAdapter } from "./blockchain/plugins/evmViemAdapter";
import { createViemClients } from "./chain/clients";
import { TokenClient } from "./chain/token";
import { loadConfig } from "./config";
import { DeploymentService } from "./deploymentService";
import { runMigrations } from "./migrate";
import { MoneyMovementService } from "./moneyMovementService";
import { PrismaStore } from "./store/prismaStore";
import { WorkerQueue } from "./workerQueue";

const logger = pino();

async function main(): Promise<void> {
  const config = loadConfig();

  // Bring the database schema up to date before serving any traffic, so a fresh
  // deploy provisions its own tables. A migration failure aborts startup.
  if (config.MIGRATE_ON_START) {
    await runMigrations(logger);
  }

  const { chain, publicClient, walletClient } = createViemClients(config.CHAIN_ID, config.RPC_URL);
  const store = new PrismaStore();
  const token = new TokenClient(publicClient, walletClient, chain, getAddress(config.TOKEN_ADDRESS), config.LOG_SCAN_CHUNK);
  const blockchain = new EvmViemAdapter(config, token, publicClient, chain);
  const service = new MoneyMovementService(config, store, blockchain);
  const deployments = new DeploymentService(config, store, publicClient, walletClient, chain);
  const worker = new WorkerQueue(store, service, config.WORKER_POLL_MS);
  if (config.WORKER_ENABLED) {
    worker.start();
  }
  const app = createApp(service, deployments, config, worker);

  app.listen(config.PORT, () => {
    logger.info({ port: config.PORT, chainId: config.CHAIN_ID }, "backend listening");
  });
}

main().catch((error) => {
  logger.error({ error }, "backend failed to start");
  process.exit(1);
});
