import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Where `npm run build` puts the dashboard (apps/web/dist), from src/ or dist/ alike. */
export const DEFAULT_WEB_DIR = fileURLToPath(new URL('../../web/dist/', import.meta.url));

export const ROLES = ['ingest', 'worker', 'api', 'web'] as const;
export type Role = (typeof ROLES)[number];

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const configSchema = z.object({
  FARO_DATABASE_URL: z
    .string({ error: 'is required' })
    .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),
  FARO_REDIS_URL: z
    .string()
    .regex(/^rediss?:\/\//, 'must be a redis:// URL')
    .optional(),
  FARO_HOST: z.string().default('0.0.0.0'),
  FARO_PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
  FARO_PUBLIC_URL: z.url().optional(),
  FARO_LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  FARO_ROLES: z
    .string()
    .default(ROLES.join(','))
    .transform((s) =>
      s
        .split(',')
        .map((r) => r.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(ROLES)).min(1, 'needs at least one role')),
  FARO_MIGRATE_ON_BOOT: bool.default(true),
  FARO_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  FARO_DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  FARO_INGEST_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(6_000),
  FARO_QUEUE_MAX_DEPTH: z.coerce.number().int().positive().default(100_000),
  FARO_PROJECT_CACHE_TTL_MS: z.coerce.number().int().min(0).default(60_000),
  FARO_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(2),
  FARO_WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  FARO_SESSION_IDLE_HOURS: z.coerce
    .number()
    .positive()
    .default(24 * 7),
  FARO_SESSION_MAX_DAYS: z.coerce.number().positive().default(30),
  /** Defaults to whether FARO_PUBLIC_URL is https. */
  FARO_COOKIE_SECURE: bool.optional(),
  FARO_LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(5),
  FARO_SOURCEMAP_MAX_FILE_MB: z.coerce.number().positive().default(20),
  FARO_SOURCEMAP_MAX_RELEASE_MB: z.coerce.number().positive().default(50),
  FARO_SOURCEMAP_CACHE_MB: z.coerce.number().positive().default(256),
  /** Directory for file-sink alerts; file sinks are disabled without it. */
  FARO_ALERT_FILE_DIR: z.string().optional(),
  /** Allow webhooks to private/loopback addresses (SSRF guard off). */
  FARO_ALERT_ALLOW_PRIVATE: bool.default(false),
  /** Hosts webhooks may reach even when they resolve to private addresses. */
  FARO_ALERT_ALLOWED_HOSTS: z
    .string()
    .default('')
    .transform((s) =>
      s
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean),
    ),
  FARO_ALERT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  FARO_ALERT_POLL_MS: z.coerce.number().int().min(50).max(60_000).default(2_000),
  FARO_ALERT_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(8),
  /** Built dashboard served by the `web` role; defaults to apps/web/dist. */
  FARO_WEB_DIR: z.string().optional(),
});

export interface Config {
  databaseUrl: string;
  redisUrl: string | undefined;
  host: string;
  port: number;
  publicUrl: string | undefined;
  logLevel: (typeof LOG_LEVELS)[number];
  roles: ReadonlySet<Role>;
  migrateOnBoot: boolean;
  shutdownTimeoutMs: number;
  dbPoolMax: number;
  ingestRateLimitPerMinute: number;
  queueMaxDepth: number;
  projectCacheTtlMs: number;
  workerConcurrency: number;
  workerBatchSize: number;
  sessionIdleMs: number;
  sessionMaxMs: number;
  cookieSecure: boolean;
  loginRateLimitPerMinute: number;
  sourcemapMaxFileBytes: number;
  sourcemapMaxReleaseBytes: number;
  sourcemapCacheBytes: number;
  webDir: string;
  alerts: AlertConfig;
}

export interface AlertConfig {
  fileDir: string | undefined;
  allowPrivate: boolean;
  allowedHosts: string[];
  timeoutMs: number;
  pollMs: number;
  maxAttempts: number;
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/** Validate environment variables. Throws `ConfigError` listing every problem at once. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // Treat empty strings as unset, which is what people mean in .env files.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  const r = configSchema.safeParse(cleaned);
  if (!r.success) {
    throw new ConfigError(
      r.error.issues.map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`),
    );
  }
  const c = r.data;
  return {
    databaseUrl: c.FARO_DATABASE_URL,
    redisUrl: c.FARO_REDIS_URL,
    host: c.FARO_HOST,
    port: c.FARO_PORT,
    publicUrl: c.FARO_PUBLIC_URL,
    logLevel: c.FARO_LOG_LEVEL,
    roles: new Set(c.FARO_ROLES),
    migrateOnBoot: c.FARO_MIGRATE_ON_BOOT,
    shutdownTimeoutMs: c.FARO_SHUTDOWN_TIMEOUT_MS,
    dbPoolMax: c.FARO_DB_POOL_MAX,
    ingestRateLimitPerMinute: c.FARO_INGEST_RATE_LIMIT_PER_MINUTE,
    queueMaxDepth: c.FARO_QUEUE_MAX_DEPTH,
    projectCacheTtlMs: c.FARO_PROJECT_CACHE_TTL_MS,
    workerConcurrency: c.FARO_WORKER_CONCURRENCY,
    workerBatchSize: c.FARO_WORKER_BATCH_SIZE,
    sessionIdleMs: c.FARO_SESSION_IDLE_HOURS * 3_600_000,
    sessionMaxMs: c.FARO_SESSION_MAX_DAYS * 86_400_000,
    cookieSecure: c.FARO_COOKIE_SECURE ?? c.FARO_PUBLIC_URL?.startsWith('https://') ?? false,
    loginRateLimitPerMinute: c.FARO_LOGIN_RATE_LIMIT_PER_MINUTE,
    sourcemapMaxFileBytes: Math.floor(c.FARO_SOURCEMAP_MAX_FILE_MB * 1024 * 1024),
    sourcemapMaxReleaseBytes: Math.floor(c.FARO_SOURCEMAP_MAX_RELEASE_MB * 1024 * 1024),
    sourcemapCacheBytes: Math.floor(c.FARO_SOURCEMAP_CACHE_MB * 1024 * 1024),
    webDir: c.FARO_WEB_DIR ?? DEFAULT_WEB_DIR,
    alerts: {
      fileDir: c.FARO_ALERT_FILE_DIR,
      allowPrivate: c.FARO_ALERT_ALLOW_PRIVATE,
      allowedHosts: c.FARO_ALERT_ALLOWED_HOSTS,
      timeoutMs: c.FARO_ALERT_TIMEOUT_MS,
      pollMs: c.FARO_ALERT_POLL_MS,
      maxAttempts: c.FARO_ALERT_MAX_ATTEMPTS,
    },
  };
}
