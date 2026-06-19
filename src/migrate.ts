import { spawn } from "node:child_process";
import type { Logger } from "pino";

/**
 * Apply committed Prisma migrations before the service starts accepting traffic.
 *
 * Uses `prisma migrate deploy`, which only applies migrations that already exist in
 * `prisma/migrations` (it never generates new ones), so it is safe to run on every
 * boot and is idempotent once a deployment is up to date. Prisma connects through the
 * datasource `directUrl` (`DIRECT_URL`) for migrations — the direct Postgres connection
 * rather than the pooled one — which is what Supabase requires.
 *
 * Running this at startup means a fresh deploy (e.g. on Render against Supabase) creates
 * its tables on its own; no manual migration step is needed.
 */
export function runMigrations(logger: Logger): Promise<void> {
  const prismaCli = require.resolve("prisma/build/index.js");

  return new Promise((resolve, reject) => {
    logger.info("applying database migrations: prisma migrate deploy");

    const child = spawn(process.execPath, [prismaCli, "migrate", "deploy"], {
      stdio: "inherit",
      env: process.env
    });

    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        logger.info("database migrations applied");
        resolve();
        return;
      }
      reject(new Error(`prisma migrate deploy exited with code ${code ?? "unknown"}`));
    });
  });
}
