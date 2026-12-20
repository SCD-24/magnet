import { defaultBudgetLimit } from '@magnet/api-contract';
import { z } from 'zod';

export const DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS = 10_000_000;
export const DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS = 100_000_000;

export const DEFAULT_PORT = 4000;

export const DEFAULT_INTERNAL_PORT = 4001;

const TLS_KEYS = ['GUARD_TLS_CERT', 'GUARD_TLS_KEY', 'GUARD_TLS_CA'] as const;

const S3_KEYS = [
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
] as const;

const MIN_TICKET_SECRET_LENGTH = 32;

export const WEB_SEARCH_PROVIDERS = ['brave'] as const;

const optionalString = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);

const buildValue = z.preprocess(
  (v) => (v === '' || v === 'unknown' ? undefined : v),
  z.string().min(1).optional(),
);

const buildTimestamp = buildValue
  .refine((v) => v === undefined || !Number.isNaN(Date.parse(v)))
  .catch(undefined);

export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    INTERNAL_PORT: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.coerce.number().int().min(0).optional(),
    ),
    LOG_LEVEL: z.string().default('info'),
    DATABASE_URL: z.string().optional(),
    OIDC_ISSUER: z.string().optional(),
    OIDC_AUDIENCE: z.string().optional(),
    OIDC_DISCOVERY_URL: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    REGISTRY_URL: z.string().optional(),
    WEB_ORIGIN: z.string().optional(),
    REGISTRY_MTLS_URL: z.string().min(1).optional(),
    MODEL_GATEWAY_URL: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    WEB_SEARCH_PROVIDER: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.enum(WEB_SEARCH_PROVIDERS).optional(),
    ),
    MAGNET_ADMIN_EMAILS: optionalString,
    MEMORY_ENGINE_URL: optionalString,
    TOOL_REGISTRY_URL: optionalString,
    OAUTH_BROKER_URL: optionalString,
    GUARD_URL: z.string().min(1).optional(),
    GUARD_TLS_CERT: z.string().min(1).optional(),
    GUARD_TLS_KEY: z.string().min(1).optional(),
    GUARD_TLS_CA: z.string().min(1).optional(),
    COMPUTER_URL: optionalString,
    COMPUTER_VMS_AVAILABLE: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().optional(),
    ),
    NATIVE_DEVELOPMENT: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().optional(),
    ),
    COMPUTER_TICKET_SECRET: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(MIN_TICKET_SECRET_LENGTH).optional(),
    ),
    SHARED_FILES_S3_ENDPOINT: optionalString,
    SHARED_FILES_S3_ACCESS_KEY: optionalString,
    SHARED_FILES_S3_SECRET_KEY: optionalString,
    SHARED_FILES_S3_REGION: optionalString,
    SHARED_FILES_S3_BUCKET: optionalString,
    SHARED_FILES_QUOTA_BYTES: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.coerce.number().int().min(1).optional(),
    ),
    MAGNET_VERSION: buildValue,
    MAGNET_BUILT_AT: buildTimestamp,
    MAGNET_LICENSE_KEY: optionalString,
    MAGNET_LICENSE_SERVER_URL: optionalString,
    MAGNET_LICENSE_HEARTBEAT_URL: optionalString,
    AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS: defaultBudgetLimit(
      DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS,
    ).optional(),
    AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS: defaultBudgetLimit(
      DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS,
    ).optional(),
  })
  .refine(
    (env) => {
      const set = S3_KEYS.filter((key) => env[key] !== undefined).length;
      return set === 0 || set === S3_KEYS.length;
    },
    {
      error:
        'SHARED_FILES_S3_ENDPOINT, SHARED_FILES_S3_ACCESS_KEY and SHARED_FILES_S3_SECRET_KEY must be set together',
    },
  )
  .refine(
    (env) => {
      const set = TLS_KEYS.filter((key) => env[key] !== undefined).length;
      if (set !== 0 && set !== TLS_KEYS.length) return false;
      if (env.REGISTRY_MTLS_URL !== undefined && set !== TLS_KEYS.length) return false;
      return set === TLS_KEYS.length || env.GUARD_URL === undefined;
    },
    {
      error:
        'GUARD_TLS_CERT, GUARD_TLS_KEY and GUARD_TLS_CA must be set together, and are required when GUARD_URL is set',
    },
  )
  .superRefine((env, ctx) => {
    if (process.env.NODE_ENV !== 'production') return;
    if (process.env.OIDC_ALLOW_INSECURE_HTTP === '1') return;
    for (const key of ['OIDC_ISSUER', 'OIDC_DISCOVERY_URL'] as const) {
      const url = env[key];
      if (url !== undefined && !/^https:\/\//i.test(url)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} must be https:// in production (or set OIDC_ALLOW_INSECURE_HTTP=1 to accept plaintext deliberately)`,
        });
      }
    }
  });

export type Config = z.output<typeof configSchema>;

export interface ServerBuild {
  version: string;
  builtAt?: string;
}

export function serverBuild(
  config: Pick<Config, 'MAGNET_VERSION' | 'MAGNET_BUILT_AT'>,
): ServerBuild | undefined {
  const { MAGNET_VERSION: version, MAGNET_BUILT_AT: builtAt } = config;
  if (version === undefined) return undefined;
  return builtAt === undefined ? { version } : { version, builtAt };
}

export const REQUIRED_IN_PRODUCTION = [
  'DATABASE_URL',
  'OIDC_ISSUER',
  'OIDC_AUDIENCE',
  'REGISTRY_URL',
  'WEB_ORIGIN',
  'GUARD_URL',
  'GUARD_TLS_CERT',
  'GUARD_TLS_KEY',
  'GUARD_TLS_CA',
] as const;
