import { z } from 'zod';

/** Default HTTP port for agent-runtime. */
export const DEFAULT_PORT = 4030;

const RUNTIME_KEYS = [
  'DATABASE_URL',
  'REGISTRY_URL',
  'MEMORY_ENGINE_URL',
  'TOOL_REGISTRY_URL',
  'RUNTIME_TLS_CERT',
  'RUNTIME_TLS_KEY',
  'RUNTIME_TLS_CA',
] as const;

/** Keys for the tool-registry connection (URL plus mTLS material, SAN spiffe://magnet.local/agent-runtime). */
const TOOL_REGISTRY_KEYS = [
  'TOOL_REGISTRY_URL',
  'RUNTIME_TLS_CERT',
  'RUNTIME_TLS_KEY',
  'RUNTIME_TLS_CA',
] as const;

/** Environment schema for agent-runtime. */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    LOG_LEVEL: z.string().default('info'),
    NODE_ENV: z.string().optional(),
    TEMPORAL_ADDRESS: z.string().default('localhost:7233'),
    TEMPORAL_NAMESPACE: z.string().default('default'),
    DATABASE_URL: z.string().min(1).optional(),
    REGISTRY_URL: z.string().min(1).optional(),
    MEMORY_ENGINE_URL: z.string().min(1).optional(),
    TOOL_REGISTRY_URL: z.string().min(1).optional(),
    RUNTIME_TLS_CERT: z.string().min(1).optional(),
    RUNTIME_TLS_KEY: z.string().min(1).optional(),
    RUNTIME_TLS_CA: z.string().min(1).optional(),
    /** Policy Guard URL (mTLS as agent-runtime); the send_agent_message tool is off when unset. */
    GUARD_URL: z.string().min(1).optional(),
    /** Channel gateway POST /internal/notify URL; delivery is disabled when unset. */
    CHANNEL_GATEWAY_NOTIFY_URL: z.string().min(1).optional(),
    /** Registry URL for mTLS ChannelLinks calls (notification routes). */
    REGISTRY_MTLS_URL: z.string().min(1).optional(),
    /** Base URL of the web app, for approval deep links. */
    WEB_APP_URL: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV !== 'production') return;
    for (const key of RUNTIME_KEYS) {
      if (value[key] === undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' });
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
    (env) => {
      const set = TOOL_REGISTRY_KEYS.filter((key) => env[key] !== undefined).length;
      return set === 0 || set === TOOL_REGISTRY_KEYS.length;
    },
    {
      message:
        'TOOL_REGISTRY_URL, RUNTIME_TLS_CERT, RUNTIME_TLS_KEY and RUNTIME_TLS_CA must be set together or not at all',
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

/** Parsed agent-runtime configuration. */
export type Config = z.output<typeof configSchema>;
