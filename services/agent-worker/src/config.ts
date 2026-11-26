import { defaultBudgetLimit } from '@magnet/api-contract';
import { refineTemporalTls, temporalTlsShape } from '@magnet/service-kit';
import { refineTemporalCodec, temporalCodecShape } from '@magnet/service-kit/temporal';
import { z } from 'zod';

/** Default HTTP port for agent-worker. */
export const DEFAULT_PORT = 4040;

/** Default of ROOM_POST_MAX_PER_TASK: room posts one task may make. */
export const DEFAULT_ROOM_POST_MAX_PER_TASK = 3;

/**
 * Default of AGENT_MAX_TOOL_ROUNDS: a high safety cap on tool-using model rounds per task step. An
 * agent with no budget row has only the deployment default budget as a spend bound (none when that
 * is off), so a cap of 200 bounds a looping agent; 0 opts out.
 */
export const DEFAULT_AGENT_MAX_TOOL_ROUNDS = 200;
/** Fewest tool rounds per step AGENT_MAX_TOOL_ROUNDS accepts when it sets a cap (0 sets none). */
export const MIN_AGENT_MAX_TOOL_ROUNDS = 4;

/**
 * Default of AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS: the fail-safe daily spend limit, in
 * micro-dollars (USD x 1e6, the unit of `runtime.agent_budget`), of an agent with no budget row.
 * A conservative safety cap against a runaway agent, not a pricing decision: operators tune it,
 * 0 turns it off, and a saved budget row always wins.
 */
export const DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS = 10_000_000;
/** Default of AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS: the monthly counterpart (micro-dollars). */
export const DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS = 100_000_000;

/** Environment keys for the Guard connection (URL plus mTLS material). */
const GUARD_KEYS = [
  'GUARD_URL',
  'GUARD_TLS_CERT',
  'GUARD_TLS_KEY',
  'GUARD_TLS_CA',
  'GUARD_TLS_DIR',
  'SPIRE_AGENT_ADMIN_SOCKET',
] as const;

/** Environment keys for the Computer Runtime connection (URL plus mTLS material). */
const COMPUTER_KEYS = [
  'COMPUTER_URL',
  'COMPUTER_TLS_CERT',
  'COMPUTER_TLS_KEY',
  'COMPUTER_TLS_CA',
] as const;

/** mTLS client material presented to memory-engine (all three with an https:// MEMORY_ENGINE_URL). */
const MEMORY_ENGINE_TLS_KEYS = [
  'MEMORY_ENGINE_TLS_CERT',
  'MEMORY_ENGINE_TLS_KEY',
  'MEMORY_ENGINE_TLS_CA',
] as const;

/** mTLS client material presented to model-gateway (all three or none). */
const MODEL_GATEWAY_TLS_KEYS = [
  'MODEL_GATEWAY_TLS_CERT',
  'MODEL_GATEWAY_TLS_KEY',
  'MODEL_GATEWAY_TLS_CA',
] as const;

/** platform-api's internal routine mutation listener (URL plus mTLS material; all or none). */
const ROUTINES_API_KEYS = [
  'ROUTINES_API_URL',
  'ROUTINES_API_TLS_CERT',
  'ROUTINES_API_TLS_KEY',
  'ROUTINES_API_TLS_CA',
] as const;

/** Shared-files object store (MinIO/S3) holding checkpointed tool results (all three or none). */
const SHARED_FILES_S3_KEYS = [
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
] as const;

/** Environment schema for agent-worker. */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    LOG_LEVEL: z.string().default('info'),
    NODE_ENV: z.string().optional(),
    TEMPORAL_ADDRESS: z.string().default('localhost:7233'),
    TEMPORAL_NAMESPACE: z.string().default('default'),
    ...temporalTlsShape,
    /** `<keyId>:<base64 of 32 bytes>` AES-256-GCM key for Temporal payloads (#906); required in production. */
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
    /** spire-agent admin socket (Delegated Identity API): per-agent SVIDs from SPIRE. */
    SPIRE_AGENT_ADMIN_SOCKET: z.string().min(1).optional(),
    COMPUTER_URL: z.string().min(1).optional(),
    COMPUTER_TLS_CERT: z.string().min(1).optional(),
    COMPUTER_TLS_KEY: z.string().min(1).optional(),
    COMPUTER_TLS_CA: z.string().min(1).optional(),
    /** memory-engine BrainLookup; https:// needs the TLS trio, http:// (Compose) needs none. */
    MEMORY_ENGINE_URL: z.string().min(1).optional(),
    MEMORY_ENGINE_TLS_CERT: z.string().min(1).optional(),
    MEMORY_ENGINE_TLS_KEY: z.string().min(1).optional(),
    MEMORY_ENGINE_TLS_CA: z.string().min(1).optional(),
    /** platform-api's internal listener; the worker sends routines mutations there. */
    ROUTINES_API_URL: z.string().min(1).optional(),
    ROUTINES_API_TLS_CERT: z.string().min(1).optional(),
    ROUTINES_API_TLS_KEY: z.string().min(1).optional(),
    ROUTINES_API_TLS_CA: z.string().min(1).optional(),
    /** Deadline per computer action; must exceed computer-runtime VM_CLAIM_TIMEOUT_SECS by at least 60 s. */
    COMPUTER_ACTION_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
    /** Room posts one task may make; each post starts its own chain, so wake caps do not bound it. */
    ROOM_POST_MAX_PER_TASK: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_ROOM_POST_MAX_PER_TASK),
    /**
     * Cap on tool-using model rounds per task step, before the wrap-up answer. Empty or unset =
     * DEFAULT_AGENT_MAX_TOOL_ROUNDS (200); 0 = no cap (an explicit operator opt-out: a step then
     * ends by its reply, its wall-time attempts, the agent's spend budget or a cancel); otherwise
     * an integer of at least MIN_AGENT_MAX_TOOL_ROUNDS, with no upper bound.
     */
    AGENT_MAX_TOOL_ROUNDS: z.preprocess(
      // Empty (as `.env` and Compose pass an unset value) means the default, not 0.
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.coerce
        .number()
        .int()
        .refine((n) => n === 0 || n >= MIN_AGENT_MAX_TOOL_ROUNDS, {
          message: `must be 0 (no cap) or at least ${MIN_AGENT_MAX_TOOL_ROUNDS}`,
        })
        .default(DEFAULT_AGENT_MAX_TOOL_ROUNDS),
    ),
    /**
     * Fail-safe spend limits of an agent with no `runtime.agent_budget` row, in micro-dollars,
     * over the UTC day and month. Empty or unset = DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS
     * (10 USD) and DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS (100 USD); 0 = no default for
     * that period (an explicit operator opt-out; both 0 = such an agent is unlimited, as before
     * #809). An agent's saved budget row, even one with null limits, always wins.
     */
    AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS: defaultBudgetLimit(
      DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS,
    ),
    AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS: defaultBudgetLimit(
      DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS,
    ),
    /** 'true' or '1' turns the native development features on; off by default (unset, empty or anything else is off). */
    NATIVE_DEVELOPMENT: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().optional(),
    ),
    SHARED_FILES_S3_ENDPOINT: z.string().min(1).optional(),
    SHARED_FILES_S3_ACCESS_KEY: z.string().min(1).optional(),
    SHARED_FILES_S3_SECRET_KEY: z.string().min(1).optional(),
    SHARED_FILES_S3_REGION: z.string().min(1).optional(),
    /** Shared-files bucket, as platform-api and computer-runtime read it; empty = unset. */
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

/** Parsed agent-worker configuration. */
export type Config = z.output<typeof configSchema>;
