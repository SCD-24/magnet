import { refineTemporalTls, temporalTlsShape } from '@magnet/service-kit';
import { refineTemporalCodec, temporalCodecShape } from '@magnet/service-kit/temporal';
import { z } from 'zod';

/** Default HTTP port for task-scheduler. */
export const DEFAULT_PORT = 4050;
/** Default interval between trigger syncs with the Agent Registry, ms. */
export const DEFAULT_TRIGGER_SYNC_INTERVAL_MS = 60_000;
/** Default interval between cron ticks, ms. */
export const DEFAULT_CRON_TICK_MS = 15_000;
/** Default interval between event drains, ms. */
export const DEFAULT_EVENT_POLL_MS = 5_000;
/** Default grace before a queued scheduler task counts as unstarted, ms. */
export const DEFAULT_START_SWEEP_GRACE_MS = 120_000;

/** Default max runs of one routine per rolling 24h. */
export const DEFAULT_ROUTINE_MAX_RUNS_PER_DAY = 48;
/** Default max routine runs per user per rolling 24h. */
export const DEFAULT_USER_ROUTINE_MAX_RUNS_PER_DAY = 200;

const SCHEDULER_KEYS = ['DATABASE_URL', 'REGISTRY_URL', 'TEMPORAL_ADDRESS'] as const;
const TLS_KEYS = ['GRPC_TLS_CERT', 'GRPC_TLS_KEY', 'GRPC_TLS_CA'] as const;

const intervalMs = (fallback: number): z.ZodDefault<z.ZodCoercedNumber> =>
  z.coerce.number().int().min(1).default(fallback);

/** Environment schema for task-scheduler. */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    LOG_LEVEL: z.string().default('info'),
    NODE_ENV: z.string().optional(),
    DATABASE_URL: z.string().min(1).optional(),
    REGISTRY_URL: z.string().min(1).optional(),
    TEMPORAL_ADDRESS: z.string().min(1).optional(),
    TEMPORAL_NAMESPACE: z.string().default('default'),
    ...temporalTlsShape,
    /** `<keyId>:<base64 of 32 bytes>` AES-256-GCM key for Temporal payloads (#906); required in production. */
    ...temporalCodecShape,
    GRPC_TLS_CERT: z.string().min(1).optional(),
    GRPC_TLS_KEY: z.string().min(1).optional(),
    GRPC_TLS_CA: z.string().min(1).optional(),
    TRIGGER_SYNC_INTERVAL_MS: intervalMs(DEFAULT_TRIGGER_SYNC_INTERVAL_MS),
    CRON_TICK_MS: intervalMs(DEFAULT_CRON_TICK_MS),
    EVENT_POLL_MS: intervalMs(DEFAULT_EVENT_POLL_MS),
    START_SWEEP_GRACE_MS: intervalMs(DEFAULT_START_SWEEP_GRACE_MS),
    ROUTINE_MAX_RUNS_PER_DAY: intervalMs(DEFAULT_ROUTINE_MAX_RUNS_PER_DAY),
    USER_ROUTINE_MAX_RUNS_PER_DAY: intervalMs(DEFAULT_USER_ROUTINE_MAX_RUNS_PER_DAY),
  })
  .superRefine(refineTemporalTls)
  .superRefine(refineTemporalCodec)
  .superRefine((value, ctx) => {
    if (value.NODE_ENV !== 'production') return;
    for (const key of SCHEDULER_KEYS) {
      if (value[key] === undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' });
      }
    }
  })
  .refine(
    (env) => {
      const set = TLS_KEYS.filter((key) => env[key] !== undefined).length;
      return set === 0 || set === TLS_KEYS.length;
    },
    { message: 'GRPC_TLS_CERT, GRPC_TLS_KEY and GRPC_TLS_CA must be set together' },
  );

/** Parsed task-scheduler configuration. */
export type Config = z.output<typeof configSchema>;
