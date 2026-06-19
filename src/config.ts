import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  API_KEY: z.string().min(16).optional(),
  ADMIN_API_KEY: z.string().min(16).optional(),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
  RPC_URL: z.string().url().default("http://127.0.0.1:8545"),
  CHAIN_ID: z.coerce.number().int().positive().default(31337),
  TOKEN_ADDRESS: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  TREASURY_ADDRESS: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  TREASURY_PRIVATE_KEY: z.string().optional(),
  HD_MNEMONIC: z.string().min(12),
  TOKEN_DECIMALS: z.coerce.number().int().min(0).max(18).default(6),
  DEPOSIT_CONFIRMATIONS: z.coerce.number().int().min(0).default(1),
  SWEEP_MIN_TOKEN_UNITS: z.coerce.bigint().default(1_000_000n),
  SWEEP_GAS_RESERVE_WEI: z.coerce.bigint().default(1_000_000_000_000_000n),
  TREASURY_MIN_TOKEN_UNITS: z.coerce.bigint().default(10_000_000n),
  WORKER_ENABLED: z.coerce.boolean().default(true),
  WORKER_POLL_MS: z.coerce.number().int().positive().default(2_000),
  // Apply committed Prisma migrations at startup so a fresh production deploy
  // creates/updates its tables automatically. Defaults on; set to a falsey value
  // (false/0/no/off) to run migrations as a separate release step instead.
  MIGRATE_ON_START: z
    .string()
    .optional()
    .transform((value) => (value === undefined ? true : !/^(false|0|no|off)$/i.test(value.trim()))),
  CHAIN_SEND_MAX_ATTEMPTS: z.coerce.number().int().positive().max(10).default(3),
  TX_CONFIRMATION_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  TX_STUCK_AFTER_MS: z.coerce.number().int().positive().default(300_000),
  REORG_CHECK_DEPTH: z.coerce.number().int().positive().default(12)
});

export type AppConfig = z.infer<typeof schema>;

export function loadConfig(overrides: Partial<Record<keyof AppConfig, unknown>> = {}): AppConfig {
  return schema.parse({ ...process.env, ...overrides });
}
