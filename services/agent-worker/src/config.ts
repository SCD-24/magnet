import { defaultBudgetLimit } from '@magnet/api-contract';
import { refineTemporalTls, temporalTlsShape } from '@magnet/service-kit';
import { refineTemporalCodec, temporalCodecShape } from '@magnet/service-kit/temporal';
import { z } from 'zod';

export const DEFAULT_PORT = 4040;

export const DEFAULT_ROOM_POST_MAX_PER_TASK = 3;

export const DEFAULT_AGENT_MAX_TOOL_ROUNDS = 200;
export const MIN_AGENT_MAX_TOOL_ROUNDS = 4;

export const DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS = 10_000_000;
export const DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS = 100_000_000;

const GUARD_KEYS = [
  'GUARD_URL',
  'GUARD_TLS_CERT',
  'GUARD_TLS_KEY',
  'GUARD_TLS_CA',
  'GUARD_TLS_DIR',
  'SPIRE_AGENT_ADMIN_SOCKET',
] as const;

const COMPUTER_KEYS = [
  'COMPUTER_URL',
  'COMPUTER_TLS_CERT',
  'COMPUTER_TLS_KEY',
  'COMPUTER_TLS_CA',
] as const;

const MEMORY_ENGINE_TLS_KEYS = [
  'MEMORY_ENGINE_TLS_CERT',
  'MEMORY_ENGINE_TLS_KEY',
  'MEMORY_ENGINE_TLS_CA',
] as const;

const MODEL_GATEWAY_TLS_KEYS = [
  'MODEL_GATEWAY_TLS_CERT',
  'MODEL_GATEWAY_TLS_KEY',
  'MODEL_GATEWAY_TLS_CA',
] as const;

const ROUTINES_API_KEYS = [
  'ROUTINES_API_URL',
  'ROUTINES_API_TLS_CERT',
  'ROUTINES_API_TLS_KEY',
  'ROUTINES_API_TLS_CA',
] as const;

const SHARED_FILES_S3_KEYS = [
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
] as const;

export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    LOG_LEVEL: z.string().default('info'),
    NODE_ENV: z.string().optional(),
    TEMPORAL_ADDRESS: z.string().default('localhost:7233'),
    TEMPORAL_NAMESPACE: z.string().default('default'),
    ...temporalTlsShape,
    ...temporalCodecShape,
    DATABASE_URL: z.string().min(1).optional(),
    MODEL_GATEWAY_URL: z.string().min(1).optional(),
    MODEL_GATEWAY_TLS_CERT: z.string().min(1).optional(),
    MODEL_GATEWAY_TLS_KEY: z.string().min(1).optional(),
    MODEL_GATEWAY_TLS_CA: z.string().min(1).optional(),
    GUARD_URL: z.string().min(1).optional(),
    GUARD_TLS_CERT: z.string().min(1).optional(),
    GUARD_TLS_KEY: z.string().min(1).optional(),
    GUARD_TLS_CA: z.string().min(1).optional(),
    GUARD_TLS_DIR: z.string().min(1).optional(),
    SPIRE_AGENT_ADMIN_SOCKET: z.string().min(1).optional(),
    COMPUTER_URL: z.string().min(1).optional(),
    COMPUTER_TLS_CERT: z.string().min(1).optional(),
    COMPUTER_TLS_KEY: z.string().min(1).optional(),
    COMPUTER_TLS_CA: z.string().min(1).optional(),
    MEMORY_ENGINE_URL: z.string().min(1).optional(),
    MEMORY_ENGINE_TLS_CERT: z.string().min(1).optional(),
    MEMORY_ENGINE_TLS_KEY: z.string().min(1).optional(),
    MEMORY_ENGINE_TLS_CA: z.string().min(1).optional(),
    ROUTINES_API_URL: z.string().min(1).optional(),
    ROUTINES_API_TLS_CERT: z.string().min(1).optional(),
    ROUTINES_API_TLS_KEY: z.string().min(1).optional(),
    ROUTINES_API_TLS_CA: z.string().min(1).optional(),
    COMPUTER_ACTION_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
    ROOM_POST_MAX_PER_TASK: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_ROOM_POST_MAX_PER_TASK),
    AGENT_MAX_TOOL_ROUNDS: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.coerce
        .number()
        .int()
        .refine((n) => n === 0 || n >= MIN_AGENT_MAX_TOOL_ROUNDS, {
          message: `must be 0 (no cap) or at least ${MIN_AGENT_MAX_TOOL_ROUNDS}`,
        })
        .default(DEFAULT_AGENT_MAX_TOOL_ROUNDS),
    ),
    AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS: defaultBudgetLimit(
      DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS,
    ),
    AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS: defaultBudgetLimit(
      DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS,
    ),
    NATIVE_DEVELOPMENT: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().optional(),
    ),
    SHARED_FILES_S3_ENDPOINT: z.string().min(1).optional(),
    SHARED_FILES_S3_ACCESS_KEY: z.string().min(1).optional(),
    SHARED_FILES_S3_SECRET_KEY: z.string().min(1).optional(),
    SHARED_FILES_S3_REGION: z.string().min(1).optional(),
    SHARED_FILES_S3_BUCKET: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
  })
  .superRefine(refineTemporalTls)
  .superRefine(refineTemporalCodec)
  .superRefine((cfg, ctx) => {
    if (cfg.NODE_ENV !== 'production') return;
    for (const key of ['DATABASE_URL', 'MODEL_GATEWAY_URL'] as const) {
      if (cfg[key] === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'required in production',
        });
      }
    }
  })
  .refine(
    (env) =>
      COMPUTER_KEYS.every((key) => env[key] === undefined) ||
      COMPUTER_KEYS.every((key) => env[key] !== undefined),
    {
      message:
        'COMPUTER_URL, COMPUTER_TLS_CERT, COMPUTER_TLS_KEY and COMPUTER_TLS_CA must be set together',
    },
  )
  .refine(
    (env) => {
      const set = MEMORY_ENGINE_TLS_KEYS.filter((key) => env[key] !== undefined);
      const needsTls = env.MEMORY_ENGINE_URL?.startsWith('https://') === true;
      return set.length === (needsTls ? MEMORY_ENGINE_TLS_KEYS.length : 0);
    },
    {
      message:
        'MEMORY_ENGINE_URL, MEMORY_ENGINE_TLS_CERT, MEMORY_ENGINE_TLS_KEY and MEMORY_ENGINE_TLS_CA must be set together',
    },
  )
  .refine(
    (env) =>
      ROUTINES_API_KEYS.every((key) => env[key] === undefined) ||
      ROUTINES_API_KEYS.every((key) => env[key] !== undefined),
    {
      message:
        'ROUTINES_API_URL, ROUTINES_API_TLS_CERT, ROUTINES_API_TLS_KEY and ROUTINES_API_TLS_CA must be set together',
    },
  )
  .refine(
    (env) => env.ROUTINES_API_URL === undefined || env.ROUTINES_API_URL.startsWith('https://'),
    { message: 'ROUTINES_API_URL must be an https:// URL' },
  )
  .refine(
    (env) => {
      const set = SHARED_FILES_S3_KEYS.filter((key) => env[key] !== undefined);
      return set.length === 0 || set.length === SHARED_FILES_S3_KEYS.length;
    },
    {
      message:
        'SHARED_FILES_S3_ENDPOINT, SHARED_FILES_S3_ACCESS_KEY and SHARED_FILES_S3_SECRET_KEY must be set together',
    },
  )
  .refine(
    (env) => {
      const set = MODEL_GATEWAY_TLS_KEYS.filter((key) => env[key] !== undefined);
      return set.length === 0 || set.length === MODEL_GATEWAY_TLS_KEYS.length;
    },
    {
      message:
        'MODEL_GATEWAY_TLS_CERT, MODEL_GATEWAY_TLS_KEY and MODEL_GATEWAY_TLS_CA must be set together',
    },
  )
  .refine(
    (env) =>
      MODEL_GATEWAY_TLS_KEYS.every((key) => env[key] === undefined) ||
      env.MODEL_GATEWAY_URL?.startsWith('https://') === true,
    { message: 'MODEL_GATEWAY_TLS_* requires an https:// MODEL_GATEWAY_URL' },
  )
  .refine(
    (env) => {
      if (GUARD_KEYS.every((key) => env[key] === undefined)) return true;
      const staticPair = env.GUARD_TLS_CERT !== undefined && env.GUARD_TLS_KEY !== undefined;
      const noStatic = env.GUARD_TLS_CERT === undefined && env.GUARD_TLS_KEY === undefined;
      const base = env.GUARD_URL !== undefined && env.GUARD_TLS_CA !== undefined;
      const perAgent =
        env.GUARD_TLS_DIR !== undefined || env.SPIRE_AGENT_ADMIN_SOCKET !== undefined;
      return base && (staticPair || noStatic) && (staticPair || perAgent);
    },
    {
      message:
        'GUARD_URL and GUARD_TLS_CA must be set with GUARD_TLS_DIR or SPIRE_AGENT_ADMIN_SOCKET and/or both GUARD_TLS_CERT and GUARD_TLS_KEY',
    },
  )
  .refine((env) => env.GUARD_TLS_DIR === undefined || env.SPIRE_AGENT_ADMIN_SOCKET === undefined, {
    message: 'GUARD_TLS_DIR and SPIRE_AGENT_ADMIN_SOCKET are alternative per-agent SVID sources',
  });

export type Config = z.output<typeof configSchema>;
