import { defaultBudgetLimit } from '@magnet/api-contract';
import { z } from 'zod';

/**
 * Default of AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS: the deployment's fail-safe daily limit
 * (micro-dollars) of an agent with no budget row and no saved user default; agent-worker's value.
 */
export const DEFAULT_AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS = 10_000_000;
/** Default of AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS: the monthly counterpart (micro-dollars). */
export const DEFAULT_AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS = 100_000_000;

/** Default HTTP port for platform-api. */
export const DEFAULT_PORT = 4000;

/** Default port of the internal mTLS listener (agent-worker routine mutations). */
export const DEFAULT_INTERNAL_PORT = 4001;

/** Environment keys for the workload mTLS material. */
const TLS_KEYS = ['GUARD_TLS_CERT', 'GUARD_TLS_KEY', 'GUARD_TLS_CA'] as const;

/** Environment keys of the shared-files object store credentials (all or none). */
const S3_KEYS = [
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
] as const;

/** Minimum length of the HMAC secret that signs computer view tickets. */
const MIN_TICKET_SECRET_LENGTH = 32;

/** Supported WEB_SEARCH_PROVIDER values (unset or empty means web search is off). */
export const WEB_SEARCH_PROVIDERS = ['brave'] as const;

/** Optional string where an empty value counts as unset. */
const optionalString = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.string().min(1).optional(),
);

/** Build env value where unset, empty and the literal `unknown` all count as no value. */
const buildValue = z.preprocess(
  (v) => (v === '' || v === 'unknown' ? undefined : v),
  z.string().min(1).optional(),
);

/** Build timestamp (ISO 8601 UTC); a value that does not parse as a date counts as no value. */
const buildTimestamp = buildValue
  .refine((v) => v === undefined || !Number.isNaN(Date.parse(v)))
  .catch(undefined);

/**
 * Environment schema for platform-api. DATABASE_URL (dev login role `magnet_platform_api`),
 * OIDC_ISSUER, OIDC_AUDIENCE, REGISTRY_URL and WEB_ORIGIN are optional in dev/test and
 * required when NODE_ENV is production (enforced by `start`). MODEL_GATEWAY_URL is optional
 * everywhere (unset → `GET /v1/models` answers 503). MEMORY_ENGINE_URL (MemoryAdmin gRPC; mTLS only
 * for an https:// URL) is optional everywhere (unset → the /v1/agents/:id/memories routes answer
 * 503). TOOL_REGISTRY_URL (tool-mcp-registry ToolAdmin gRPC; mTLS only for an https:// URL) is
 * optional everywhere (unset → the /v1/agents/:id/tools routes answer 503). OAUTH_BROKER_URL (oauth-broker
 * ConnectionCredentials gRPC; mTLS only for an https:// URL) is optional everywhere (empty = unset).
 * OIDC_DISCOVERY_URL is optional everywhere
 * (empty = unset): when set, OIDC discovery is fetched from it instead of OIDC_ISSUER, while
 * the token `iss` is still checked against OIDC_ISSUER. When NODE_ENV is production OIDC_ISSUER and
 * OIDC_DISCOVERY_URL must be https:// (case-insensitive) unless OIDC_ALLOW_INSECURE_HTTP=1.
 * SHARED_FILES_S3_ENDPOINT / _ACCESS_KEY /
 * _SECRET_KEY (all or none; optional _REGION) point at the MinIO bucket behind the shared folder
 * (SHARED_FILES_S3_BUCKET, default `magnet-shared`; empty = unset)
 * (unset → the /v1/shared-files routes answer 503); SHARED_FILES_QUOTA_BYTES caps a user's total
 * stored bytes (default 5 GiB, beyond it uploads answer 507). COMPUTER_URL (Computer Runtime gRPC;
 * must be https:// with GUARD_TLS_CERT/KEY/CA (mTLS); without mTLS - h2c for http://, server TLS
 * with no client certificate for https:// without those files - only with
 * MAGNET_INSECURE_DEV_AUTH=1) and COMPUTER_TICKET_SECRET (HMAC key for computer view tickets,
 * at least 32 characters) are both needed for the /v1/agents/:id/computer routes and
 * /v1/computer/stream; when either is unset they answer 503. NATIVE_DEVELOPMENT (`true` or `1`)
 * turns on the native development features - the Developer and QA setups, the dev skills, the
 * engineering pattern skills, and new grants of the plan tool; off when unset, and the shipped
 * deploy files switch it on. WEB_SEARCH_PROVIDER (`brave` or empty) only tells
 * GET /v1/model-providers whether web search is available on this deployment.
 */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    // Internal mTLS listener (POST /v1/routine-actions, agent-worker only); served only in full
    // mode with the GUARD_TLS_* trio, which is its server certificate. Unset or empty means
    // DEFAULT_INTERNAL_PORT (applied by `start`).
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
    // 'brave' or empty/unset; same value as agent-runtime's and connector-runner's. Only decides
    // whether GET /v1/model-providers reports web search as available.
    WEB_SEARCH_PROVIDER: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.enum(WEB_SEARCH_PROVIDERS).optional(),
    ),
    // Comma-separated admin emails (verified, case-insensitive); unset or empty means nobody.
    MAGNET_ADMIN_EMAILS: optionalString,
    MEMORY_ENGINE_URL: optionalString,
    TOOL_REGISTRY_URL: optionalString,
    OAUTH_BROKER_URL: optionalString,
    GUARD_URL: z.string().min(1).optional(),
    GUARD_TLS_CERT: z.string().min(1).optional(),
    GUARD_TLS_KEY: z.string().min(1).optional(),
    GUARD_TLS_CA: z.string().min(1).optional(),
    COMPUTER_URL: optionalString,
    // True only where computer-runtime drives real VMs (it ships with a fake driver until #182/#184).
    COMPUTER_VMS_AVAILABLE: z.preprocess(
      (v) => (typeof v === 'string' ? ['true', '1'].includes(v.trim().toLowerCase()) : v),
      z.boolean().optional(),
    ),
    // NATIVE_DEVELOPMENT: 'true' or '1' turns on the native development features - the Developer
    // and QA setups, the dev skills, the engineering pattern skills, and new grants of the plan
    // tool; off when unset (empty or anything else is off); the shipped deploy files switch it on.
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
    // Same key as agent-worker and computer-runtime read; empty or unset means SHARED_BUCKET
    // (applied by buildSharedFilesService).
    SHARED_FILES_S3_BUCKET: optionalString,
    SHARED_FILES_QUOTA_BYTES: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.coerce.number().int().min(1).optional(),
    ),
    // Server build reported by GET /v1/me; without MAGNET_VERSION the `server` field is omitted.
    MAGNET_VERSION: buildValue,
    MAGNET_BUILT_AT: buildTimestamp,
    // License key (#977), sent with the lease request to MAGNET_LICENSE_SERVER_URL; empty or unset
    // means no key. A bad key is never a startup error: the state is `invalid` and the cap is 1.
    MAGNET_LICENSE_KEY: optionalString,
    // License server base URL (#977): leases are requested from {url}/v1/leases. No default: unset
    // or empty means no request, state `unregistered` and an account cap of 1. Must be https://
    // when NODE_ENV is production (another value is logged and treated as unset).
    MAGNET_LICENSE_SERVER_URL: optionalString,
    // Daily usage report (#977 F2b): the HTTPS URL to post three account counts to. No default, so
    // reporting is OFF unless a deploy sets it (and only with NODE_ENV=production). It is never set in
    // a repository deploy file: the privacy notice and the lawyer's confirmation come first. No proxy
    // key exists, so a network that needs a proxy cannot report.
    MAGNET_LICENSE_HEARTBEAT_URL: optionalString,
    // The deployment default budget GET /v1/agents/:id/budget reports for an agent with no budget
    // row and no saved user default; the same keys and parser as agent-worker, which enforces it.
    // Empty or unset = 10 USD / 100 USD (unset parses as undefined; deploymentBudgetOf applies the
    // fallback); 0 = no default for that period.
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
    // OIDC discovery and keys are fetched from these; plaintext only on a deliberate opt-in.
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

/** Parsed platform-api configuration. */
export type Config = z.output<typeof configSchema>;

/** Server build reported by GET /v1/me. */
export interface ServerBuild {
  version: string;
  /** Build time (ISO 8601 UTC); absent when MAGNET_BUILT_AT has no parseable value. */
  builtAt?: string;
}

/**
 * The server build from config, or undefined when MAGNET_VERSION has no value.
 * @param config - parsed configuration.
 */
export function serverBuild(
  config: Pick<Config, 'MAGNET_VERSION' | 'MAGNET_BUILT_AT'>,
): ServerBuild | undefined {
  const { MAGNET_VERSION: version, MAGNET_BUILT_AT: builtAt } = config;
  if (version === undefined) return undefined;
  return builtAt === undefined ? { version } : { version, builtAt };
}

/** Config keys that must be set in production. */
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
