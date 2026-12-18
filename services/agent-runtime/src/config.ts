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

/** Supported WEB_SEARCH_PROVIDER values (unset or empty disables web_search). */
export const SEARCH_PROVIDERS = ['brave'] as const;

/** Default HTTP port for agent-runtime. */
export const DEFAULT_PORT = 4030;
export { DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE };
/** Default max failed Guard attempts at one event before a wake subscriber gives up on it. */
export const DEFAULT_WAKE_RETRY_MAX_ATTEMPTS = 20;
/** Default max age, ms, of a wake event's first failed Guard attempt before it is given up on. */
export const DEFAULT_WAKE_RETRY_MAX_AGE_MS = 900_000;

/** Default budget, in minutes, of one plan run (PLAN_RUN_MAX_MINUTES). */
export const DEFAULT_PLAN_RUN_MAX_MINUTES = 120;
/** Smallest PLAN_RUN_MAX_MINUTES. */
export const MIN_PLAN_RUN_MAX_MINUTES = 5;

/** How long a wake subscriber keeps retrying one event whose Guard call fails. */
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

/** The agent-runtime workload's mTLS files: all three or none, in every environment. */
export const RUNTIME_TLS_KEYS = ['RUNTIME_TLS_CERT', 'RUNTIME_TLS_KEY', 'RUNTIME_TLS_CA'] as const;

/**
 * Names of the unset RUNTIME_TLS_* keys when the trio is only partly set; empty when all three
 * or none are set.
 * @param env - parsed environment.
 */
export function partialRuntimeTls(env: Partial<Record<string, unknown>>): string[] {
  const unset = RUNTIME_TLS_KEYS.filter((key) => env[key] === undefined);
  return unset.length === RUNTIME_TLS_KEYS.length ? [] : unset;
}

/**
 * Reads WORK_ITEM_WAKES_ENABLED: 'on' when unset, empty, 'true' or '1'; 'off' for 'false' or '0';
 * 'invalid' (treated as off) for anything else.
 * @param v - the raw value.
 */
function workItemWakesSetting(v: unknown): unknown {
  if (v === undefined) return 'on';
  if (typeof v !== 'string') return v;
  const value = v.trim().toLowerCase();
  if (value === '' || value === 'true' || value === '1') return 'on';
  return value === 'false' || value === '0' ? 'off' : 'invalid';
}

/** Environment schema for agent-runtime. */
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
    REGISTRY_URL: z.string().min(1).optional(),
    MEMORY_ENGINE_URL: z.string().min(1).optional(),
    TOOL_REGISTRY_URL: z.string().min(1).optional(),
    RUNTIME_TLS_CERT: z.string().min(1).optional(),
    RUNTIME_TLS_KEY: z.string().min(1).optional(),
    RUNTIME_TLS_CA: z.string().min(1).optional(),
    /** Model gateway URL for ProviderConnections.HasCredentials (web-search key check); optional everywhere, web_search is not offered when unset. */
    MODEL_GATEWAY_URL: z.string().min(1).optional(),
    /** Search provider the connector-runner serves (same values as there); web_search is not offered when unset or empty. */
    WEB_SEARCH_PROVIDER: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.enum(SEARCH_PROVIDERS).optional(),
    ),
    /** Policy Guard URL (mTLS as agent-runtime); the send_agent_message tool is off (and agents are told so) when unset. */
    GUARD_URL: z.string().min(1).optional(),
    /** SPIRE server Entry API address (`unix:///path` admin socket or http(s) URL); per-agent SPIRE entries are not registered when unset. */
    SPIRE_SERVER_ADDRESS: z.string().min(1).optional(),
    /** Computer Runtime URL (as set on agent-worker); computer tools are not offered when unset. */
    COMPUTER_URL: z.string().min(1).optional(),
    /** True only where computer-runtime drives real VMs; otherwise computer tools are not offered. */
    COMPUTER_VMS_AVAILABLE: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().default(false),
    ),
    /** 'true' or '1' turns the native development features on; off by default (unset, empty or anything else is off). */
    NATIVE_DEVELOPMENT: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().optional(),
    ),
    /** Channel gateway POST /internal/notify URL; delivery is disabled when unset. */
    CHANNEL_GATEWAY_NOTIFY_URL: z.string().min(1).optional(),
    /** Registry URL for mTLS ChannelLinks calls (notification routes). */
    REGISTRY_MTLS_URL: z.string().min(1).optional(),
    /** Base URL of the web app, for approval deep links. */
    WEB_APP_URL: z.string().min(1).optional(),
    /** Highest hop an agent message may carry. */
    AGENT_MESSAGE_MAX_HOPS: z.coerce
      .number()
      .int()
      .min(1, 'AGENT_MESSAGE_MAX_HOPS must be an integer >= 1 (unset it for the default)')
      .default(DEFAULT_AGENT_MESSAGE_LIMITS.maxHops),
    /** Max recipient tasks woken per conversation by agent messages. */
    AGENT_MESSAGE_MAX_WAKES_PER_CORRELATION: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_AGENT_MESSAGE_LIMITS.maxWakesPerCorrelation),
    /** Max agent messages one sender task may send. */
    AGENT_MESSAGE_MAX_FANOUT_PER_TASK: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_AGENT_MESSAGE_LIMITS.maxFanOutPerTask),
    /**
     * Registers the work-item wake subscriber (ADR 0003): a work_item.transitioned event then
     * wakes the agents it names. On by default: unset or empty is on, 'false' or '0' (trimmed, any
     * case) is off, 'true' or '1' is on. Any other value is off, and startRuntime logs one warning
     * (see {@link workItemWakesWarning}), so a typo never turns wakes on by accident.
     */
    WORK_ITEM_WAKES_ENABLED: z.preprocess(workItemWakesSetting, z.enum(['on', 'off', 'invalid'])),
    /** Max wakes the transitions of one work item may cause per window; 0 (the default) = no cap. */
    WORK_ITEM_MAX_WAKES_PER_ITEM: z.coerce
      .number()
      .int()
      .min(0)
      .default(DEFAULT_WORK_ITEM_WAKE_LIMITS.maxWakesPerItem),
    /** Max wakes one agent may get from work-item transitions per window; 0 (the default) = no cap. */
    WORK_ITEM_MAX_WAKES_PER_RECIPIENT: z.coerce
      .number()
      .int()
      .min(0)
      .default(DEFAULT_WORK_ITEM_WAKE_LIMITS.maxWakesPerRecipient),
    /** Length in hours of the window the two work-item wake caps count over. */
    WORK_ITEM_WAKE_WINDOW_HOURS: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_WORK_ITEM_WAKE_LIMITS.wakeWindowHours),
    ...workItemPurgeShape,
    ...taskReconcileShape,
    /** Max sub-agents running at once per root task (the Guard reads the same name). */
    SUB_AGENT_MAX_CONCURRENT: z.coerce
      .number()
      .int()
      .min(1, 'SUB_AGENT_MAX_CONCURRENT must be an integer >= 1')
      .max(MAX_SUB_AGENT_CONCURRENT, 'SUB_AGENT_MAX_CONCURRENT must be <= 1000')
      .default(DEFAULT_SUB_AGENT_MAX_CONCURRENT),
    /** Deepest sub-agent nesting (the Guard reads the same name). */
    SUB_AGENT_MAX_DEPTH: z.coerce
      .number()
      .int()
      .min(1, 'SUB_AGENT_MAX_DEPTH must be an integer >= 1')
      .max(MAX_SUB_AGENT_DEPTH, 'SUB_AGENT_MAX_DEPTH must be <= 10')
      .default(DEFAULT_SUB_AGENT_MAX_DEPTH),
    /** Max sub-agents one root task may ever create (the Guard reads the same name). */
    SUB_AGENT_MAX_TOTAL: z.coerce
      .number()
      .int()
      .min(1, 'SUB_AGENT_MAX_TOTAL must be an integer >= 1')
      .max(MAX_SUB_AGENT_TOTAL, 'SUB_AGENT_MAX_TOTAL must be <= 10000')
      .default(DEFAULT_SUB_AGENT_MAX_TOTAL),
    /** Max plan-task sub-agents of one plan running at once. */
    SUB_AGENT_WAVE_WIDTH: z.coerce
      .number()
      .int()
      .min(1, 'SUB_AGENT_WAVE_WIDTH must be an integer >= 1')
      .max(MAX_SUB_AGENT_WAVE_WIDTH, 'SUB_AGENT_WAVE_WIDTH must be <= 16')
      .default(DEFAULT_SUB_AGENT_WAVE_WIDTH),
    /** Budget, in minutes, of one plan run in the VM, retries and the rerun included. */
    PLAN_RUN_MAX_MINUTES: z.coerce
      .number()
      .int()
      .min(MIN_PLAN_RUN_MAX_MINUTES, 'PLAN_RUN_MAX_MINUTES must be an integer >= 5')
      .max(
        PLAN_RUN_MAX_MINUTES_LIMIT,
        `PLAN_RUN_MAX_MINUTES must be <= ${PLAN_RUN_MAX_MINUTES_LIMIT}`,
      )
      .default(DEFAULT_PLAN_RUN_MAX_MINUTES),
    /** Max room members woken by one message posted to a room. */
    ROOM_MAX_WAKES_PER_MESSAGE: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_ROOM_MAX_WAKES_PER_MESSAGE),
    /** Failed Guard attempts at one room wake event before it is dropped as guard_unavailable. */
    WAKE_RETRY_MAX_ATTEMPTS: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_WAKE_RETRY_MAX_ATTEMPTS),
    /** Ms since an event's first failed Guard attempt after which it is dropped as guard_unavailable. */
    WAKE_RETRY_MAX_AGE_MS: z.coerce.number().int().min(1).default(DEFAULT_WAKE_RETRY_MAX_AGE_MS),
    /** Max agent messages one user's agents may send per hour. */
    AGENT_MESSAGE_MAX_PER_USER_PER_HOUR: z.coerce
      .number()
      .int()
      .min(1)
      .default(DEFAULT_AGENT_MESSAGE_LIMITS.maxPerUserPerHour),
  })
  .superRefine(refineTemporalTls)
  .superRefine(refineTemporalCodec)
  .superRefine((value, ctx) => {
    // A half-configured TLS trio is a mistake, not a choice: refuse to start in every environment.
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
    // Inter-service calls to the registry and memory-engine are mTLS in production: any other
    // scheme (HTTP://, scheme-less host:port) would build a plaintext client.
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
  // TOOL_REGISTRY_URL needs the RUNTIME_TLS_* trio (mTLS to tool-mcp-registry). The trio may
  // also be set alone for GUARD_URL / channel delivery without enabling the tool catalog —
  // compose wires messaging that way while tool-mcp-registry stays opt-in (#309).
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

/**
 * Names (never values) of the keys that keep channel delivery disabled; empty when enabled.
 * @param config - parsed configuration.
 */
export function missingDeliveryKeys(config: Config): string[] {
  return DELIVERY_KEYS.filter((key) => config[key] === undefined);
}

/**
 * The agent messaging caps from configuration.
 * @param config - parsed configuration.
 */
export function agentMessageLimits(config: Config): AgentMessageLimits {
  return {
    maxHops: config.AGENT_MESSAGE_MAX_HOPS,
    maxWakesPerCorrelation: config.AGENT_MESSAGE_MAX_WAKES_PER_CORRELATION,
    maxFanOutPerTask: config.AGENT_MESSAGE_MAX_FANOUT_PER_TASK,
    maxPerUserPerHour: config.AGENT_MESSAGE_MAX_PER_USER_PER_HOUR,
  };
}

/**
 * Whether work-item transitions wake agents: on unless WORK_ITEM_WAKES_ENABLED is 'false' or '0'
 * (or an unrecognised value, which is off).
 * @param config - parsed configuration.
 */
export function workItemWakesEnabled(config: Config): boolean {
  return config.WORK_ITEM_WAKES_ENABLED === 'on';
}

/**
 * The startup warning for a WORK_ITEM_WAKES_ENABLED value that is none of true, 1, false or 0.
 * @param config - parsed configuration.
 * @returns the message, or undefined when the value was recognised.
 */
export function workItemWakesWarning(config: Config): string | undefined {
  return config.WORK_ITEM_WAKES_ENABLED === 'invalid'
    ? 'WORK_ITEM_WAKES_ENABLED is not one of true, 1, false or 0: work-item wakes are off'
    : undefined;
}

/**
 * The work-item wake caps from configuration.
 * @param config - parsed configuration.
 */
export function workItemWakeLimits(config: Config): WorkItemWakeLimits {
  return {
    maxWakesPerItem: config.WORK_ITEM_MAX_WAKES_PER_ITEM,
    maxWakesPerRecipient: config.WORK_ITEM_MAX_WAKES_PER_RECIPIENT,
    wakeWindowHours: config.WORK_ITEM_WAKE_WINDOW_HOURS,
  };
}

/**
 * The sub-agent limits from configuration; the Guard reads the same variables with the same
 * defaults, so both refuse at the same point.
 * @param config - parsed configuration.
 */
export function subAgentLimits(config: Config): SubAgentLimits {
  return {
    maxConcurrent: config.SUB_AGENT_MAX_CONCURRENT,
    maxDepth: config.SUB_AGENT_MAX_DEPTH,
    maxTotal: config.SUB_AGENT_MAX_TOTAL,
    waveWidth: config.SUB_AGENT_WAVE_WIDTH,
  };
}

/**
 * Whether the native development features are on (NATIVE_DEVELOPMENT is 'true' or '1').
 * @param config - parsed configuration.
 */
export function nativeDevelopment(config: Config): boolean {
  return config.NATIVE_DEVELOPMENT === true;
}

/**
 * The wake subscribers' per-event retry cap from configuration.
 * @param config - parsed configuration.
 */
export function wakeRetryLimits(config: Config): WakeRetryLimits {
  return { maxAttempts: config.WAKE_RETRY_MAX_ATTEMPTS, maxAgeMs: config.WAKE_RETRY_MAX_AGE_MS };
}

/** Parsed agent-runtime configuration. */
export type Config = z.output<typeof configSchema>;

/**
 * The retry caps in force: the injected limits, else the defaults.
 * @param limits - the injected limits, if any.
 */
export function effectiveWakeRetry(limits?: WakeRetryLimits): WakeRetryLimits {
  return {
    maxAttempts: limits?.maxAttempts ?? DEFAULT_WAKE_RETRY_MAX_ATTEMPTS,
    maxAgeMs: limits?.maxAgeMs ?? DEFAULT_WAKE_RETRY_MAX_AGE_MS,
  };
}
