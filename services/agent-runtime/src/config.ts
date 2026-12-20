import { DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE } from '@magnet/api-contract';
import {
  DEFAULT_AGENT_MESSAGE_LIMITS,
  DEFAULT_WORK_ITEM_WAKE_LIMITS,
  PLAN_RUN_MAX_MINUTES_LIMIT,
} from '@magnet/runtime-contracts';
import type { AgentMessageLimits, WorkItemWakeLimits } from '@magnet/runtime-contracts';
import { refineTemporalTls, temporalTlsShape } from '@magnet/service-kit';
import { refineTemporalCodec, temporalCodecShape } from '@magnet/service-kit/temporal';
import { z } from 'zod';
import {
  DEFAULT_SUB_AGENT_MAX_CONCURRENT,
  DEFAULT_SUB_AGENT_MAX_DEPTH,
  DEFAULT_SUB_AGENT_MAX_TOTAL,
  DEFAULT_SUB_AGENT_WAVE_WIDTH,
  MAX_SUB_AGENT_CONCURRENT,
  MAX_SUB_AGENT_DEPTH,
  MAX_SUB_AGENT_TOTAL,
  MAX_SUB_AGENT_WAVE_WIDTH,
} from './sub-agent-limits.js';
import type { SubAgentLimits } from './sub-agent-types.js';
import { taskReconcileShape } from './task-reconcile-config.js';
import { workItemPurgeShape } from './work-item-purge-config.js';

export const SEARCH_PROVIDERS = ['brave'] as const;

export const DEFAULT_PORT = 4030;
export { DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE };
export const DEFAULT_WAKE_RETRY_MAX_ATTEMPTS = 20;
export const DEFAULT_WAKE_RETRY_MAX_AGE_MS = 900_000;

export const DEFAULT_PLAN_RUN_MAX_MINUTES = 120;
export const MIN_PLAN_RUN_MAX_MINUTES = 5;

export interface WakeRetryLimits {
  maxAttempts: number;
  maxAgeMs: number;
}

const RUNTIME_KEYS = [
  'DATABASE_URL',
  'REGISTRY_URL',
  'MEMORY_ENGINE_URL',
  'TOOL_REGISTRY_URL',
  'RUNTIME_TLS_CERT',
  'RUNTIME_TLS_KEY',
  'RUNTIME_TLS_CA',
] as const;

const PEER_URL_KEYS = ['REGISTRY_URL', 'MEMORY_ENGINE_URL'] as const;

export const RUNTIME_TLS_KEYS = ['RUNTIME_TLS_CERT', 'RUNTIME_TLS_KEY', 'RUNTIME_TLS_CA'] as const;

export function partialRuntimeTls(env: Partial<Record<string, unknown>>): string[] {
  const unset = RUNTIME_TLS_KEYS.filter((key) => env[key] === undefined);
  return unset.length === RUNTIME_TLS_KEYS.length ? [] : unset;
}

function workItemWakesSetting(v: unknown): unknown {
  if (v === undefined) return 'on';
  if (typeof v !== 'string') return v;
  const value = v.trim().toLowerCase();
  if (value === '' || value === 'true' || value === '1') return 'on';
  return value === 'false' || value === '0' ? 'off' : 'invalid';
}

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
    REGISTRY_URL: z.string().min(1).optional(),
    MEMORY_ENGINE_URL: z.string().min(1).optional(),
    TOOL_REGISTRY_URL: z.string().min(1).optional(),
    RUNTIME_TLS_CERT: z.string().min(1).optional(),
    RUNTIME_TLS_KEY: z.string().min(1).optional(),
    RUNTIME_TLS_CA: z.string().min(1).optional(),
    MODEL_GATEWAY_URL: z.string().min(1).optional(),
    WEB_SEARCH_PROVIDER: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.enum(SEARCH_PROVIDERS).optional(),
    ),
    GUARD_URL: z.string().min(1).optional(),
    SPIRE_SERVER_ADDRESS: z.string().min(1).optional(),
    COMPUTER_URL: z.string().min(1).optional(),
    COMPUTER_VMS_AVAILABLE: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().default(false),
    ),
    NATIVE_DEVELOPMENT: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().optional(),
    ),
    CHANNEL_GATEWAY_NOTIFY_URL: z.string().min(1).optional(),
    REGISTRY_MTLS_URL: z.string().min(1).optional(),
    WEB_APP_URL: z.string().min(1).optional(),
    AGENT_MESSAGE_MAX_HOPS: z.coerce
      .number()
      .int()
      .min(1, 'AGENT_MESSAGE_MAX_HOPS must be an integer >= 1 (unset it for the default)')
      .default(DEFAULT_AGENT_MESSAGE_LIMITS.maxHops),
    AGENT_MESSAGE_MAX_WAKES_PER_CORRELATION: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_AGENT_MESSAGE_LIMITS.maxWakesPerCorrelation),
    AGENT_MESSAGE_MAX_FANOUT_PER_TASK: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_AGENT_MESSAGE_LIMITS.maxFanOutPerTask),
    WORK_ITEM_WAKES_ENABLED: z.preprocess(workItemWakesSetting, z.enum(['on', 'off', 'invalid'])),
    WORK_ITEM_MAX_WAKES_PER_ITEM: z.coerce
      .number()
      .int()
      .min(0)
      .default(DEFAULT_WORK_ITEM_WAKE_LIMITS.maxWakesPerItem),
    WORK_ITEM_MAX_WAKES_PER_RECIPIENT: z.coerce
      .number()
      .int()
      .min(0)
      .default(DEFAULT_WORK_ITEM_WAKE_LIMITS.maxWakesPerRecipient),
    WORK_ITEM_WAKE_WINDOW_HOURS: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_WORK_ITEM_WAKE_LIMITS.wakeWindowHours),
    ...workItemPurgeShape,
    ...taskReconcileShape,
    SUB_AGENT_MAX_CONCURRENT: z.coerce
      .number()
      .int()
      .min(1, 'SUB_AGENT_MAX_CONCURRENT must be an integer >= 1')
      .max(MAX_SUB_AGENT_CONCURRENT, 'SUB_AGENT_MAX_CONCURRENT must be <= 1000')
      .default(DEFAULT_SUB_AGENT_MAX_CONCURRENT),
    SUB_AGENT_MAX_DEPTH: z.coerce
      .number()
      .int()
      .min(1, 'SUB_AGENT_MAX_DEPTH must be an integer >= 1')
      .max(MAX_SUB_AGENT_DEPTH, 'SUB_AGENT_MAX_DEPTH must be <= 10')
      .default(DEFAULT_SUB_AGENT_MAX_DEPTH),
    SUB_AGENT_MAX_TOTAL: z.coerce
      .number()
      .int()
      .min(1, 'SUB_AGENT_MAX_TOTAL must be an integer >= 1')
      .max(MAX_SUB_AGENT_TOTAL, 'SUB_AGENT_MAX_TOTAL must be <= 10000')
      .default(DEFAULT_SUB_AGENT_MAX_TOTAL),
    SUB_AGENT_WAVE_WIDTH: z.coerce
      .number()
      .int()
      .min(1, 'SUB_AGENT_WAVE_WIDTH must be an integer >= 1')
      .max(MAX_SUB_AGENT_WAVE_WIDTH, 'SUB_AGENT_WAVE_WIDTH must be <= 16')
      .default(DEFAULT_SUB_AGENT_WAVE_WIDTH),
    PLAN_RUN_MAX_MINUTES: z.coerce
      .number()
      .int()
      .min(MIN_PLAN_RUN_MAX_MINUTES, 'PLAN_RUN_MAX_MINUTES must be an integer >= 5')
      .max(
        PLAN_RUN_MAX_MINUTES_LIMIT,
        `PLAN_RUN_MAX_MINUTES must be <= ${PLAN_RUN_MAX_MINUTES_LIMIT}`,
      )
      .default(DEFAULT_PLAN_RUN_MAX_MINUTES),
    ROOM_MAX_WAKES_PER_MESSAGE: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE),
    WAKE_RETRY_MAX_ATTEMPTS: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_WAKE_RETRY_MAX_ATTEMPTS),
    WAKE_RETRY_MAX_AGE_MS: z.coerce.number().int().min(1).default(DEFAULT_WAKE_RETRY_MAX_AGE_MS),
    AGENT_MESSAGE_MAX_PER_USER_PER_HOUR: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_AGENT_MESSAGE_LIMITS.maxPerUserPerHour),
  })
  .superRefine(refineTemporalTls)
  .superRefine(refineTemporalCodec)
  .superRefine((value, ctx) => {
    for (const key of partialRuntimeTls(value)) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message:
          'RUNTIME_TLS_CERT, RUNTIME_TLS_KEY and RUNTIME_TLS_CA must be set together (all three or none)',
      });
    }
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV !== 'production') return;
    for (const key of RUNTIME_KEYS) {
      if (value[key] === undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' });
      }
    }
    for (const key of PEER_URL_KEYS) {
      if (value[key] !== undefined && !value[key].startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} must be https:// in production`,
        });
      }
    }
  })
  .refine(
    (env) =>
      env.GUARD_URL === undefined ||
      (env.RUNTIME_TLS_CERT !== undefined &&
        env.RUNTIME_TLS_KEY !== undefined &&
        env.RUNTIME_TLS_CA !== undefined),
    { message: 'GUARD_URL requires RUNTIME_TLS_CERT, RUNTIME_TLS_KEY and RUNTIME_TLS_CA' },
  )
  .refine(
    (env) =>
      env.TOOL_REGISTRY_URL === undefined ||
      (env.RUNTIME_TLS_CERT !== undefined &&
        env.RUNTIME_TLS_KEY !== undefined &&
        env.RUNTIME_TLS_CA !== undefined),
    {
      message: 'TOOL_REGISTRY_URL requires RUNTIME_TLS_CERT, RUNTIME_TLS_KEY and RUNTIME_TLS_CA',
    },
  );

const DELIVERY_KEYS = [
  'CHANNEL_GATEWAY_NOTIFY_URL',
  'REGISTRY_MTLS_URL',
  'WEB_APP_URL',
  'RUNTIME_TLS_CERT',
  'RUNTIME_TLS_KEY',
  'RUNTIME_TLS_CA',
] as const;

export function missingDeliveryKeys(config: Config): string[] {
  return DELIVERY_KEYS.filter((key) => config[key] === undefined);
}

export function agentMessageLimits(config: Config): AgentMessageLimits {
  return {
    maxHops: config.AGENT_MESSAGE_MAX_HOPS,
    maxWakesPerCorrelation: config.AGENT_MESSAGE_MAX_WAKES_PER_CORRELATION,
    maxFanOutPerTask: config.AGENT_MESSAGE_MAX_FANOUT_PER_TASK,
    maxPerUserPerHour: config.AGENT_MESSAGE_MAX_PER_USER_PER_HOUR,
  };
}

export function workItemWakesEnabled(config: Config): boolean {
  return config.WORK_ITEM_WAKES_ENABLED === 'on';
}

export function workItemWakesWarning(config: Config): string | undefined {
  return config.WORK_ITEM_WAKES_ENABLED === 'invalid'
    ? 'WORK_ITEM_WAKES_ENABLED is not one of true, 1, false or 0: work-item wakes are off'
    : undefined;
}

export function workItemWakeLimits(config: Config): WorkItemWakeLimits {
  return {
    maxWakesPerItem: config.WORK_ITEM_MAX_WAKES_PER_ITEM,
    maxWakesPerRecipient: config.WORK_ITEM_MAX_WAKES_PER_RECIPIENT,
    wakeWindowHours: config.WORK_ITEM_WAKE_WINDOW_HOURS,
  };
}

export function subAgentLimits(config: Config): SubAgentLimits {
  return {
    maxConcurrent: config.SUB_AGENT_MAX_CONCURRENT,
    maxDepth: config.SUB_AGENT_MAX_DEPTH,
    maxTotal: config.SUB_AGENT_MAX_TOTAL,
    waveWidth: config.SUB_AGENT_WAVE_WIDTH,
  };
}

export function nativeDevelopment(config: Config): boolean {
  return config.NATIVE_DEVELOPMENT === true;
}

export function wakeRetryLimits(config: Config): WakeRetryLimits {
  return { maxAttempts: config.WAKE_RETRY_MAX_ATTEMPTS, maxAgeMs: config.WAKE_RETRY_MAX_AGE_MS };
}

export type Config = z.output<typeof configSchema>;

export function effectiveWakeRetry(limits?: WakeRetryLimits): WakeRetryLimits {
  return {
    maxAttempts: limits?.maxAttempts ?? DEFAULT_WAKE_RETRY_MAX_ATTEMPTS,
    maxAgeMs: limits?.maxAgeMs ?? DEFAULT_WAKE_RETRY_MAX_AGE_MS,
  };
}
