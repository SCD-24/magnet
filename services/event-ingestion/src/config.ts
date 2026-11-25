import { z } from 'zod';

/** Default HTTP port for event-ingestion. */
export const DEFAULT_PORT = 4010;

/** Default mTLS port of the channel-messages listener. */
export const DEFAULT_CHANNEL_PORT = 4011;

const REQUIRED_IN_PRODUCTION = [
  'DATABASE_URL',
  'OIDC_ISSUER',
  'OIDC_AUDIENCE',
  'REGISTRY_URL',
  'WEB_ORIGIN',
  'CHANNEL_TLS_CERT',
  'CHANNEL_TLS_KEY',
  'CHANNEL_TLS_CA',
] as const;

/**
 * Environment schema for event-ingestion. OIDC_DISCOVERY_URL is optional everywhere (empty =
 * unset): a container-reachable realm URL used to fetch OIDC discovery; the token `iss` is
 * still checked against OIDC_ISSUER. In production OIDC_ISSUER and OIDC_DISCOVERY_URL must be
 * https:// (case-insensitive) unless OIDC_ALLOW_INSECURE_HTTP=1.
 */
export const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
    CHANNEL_PORT: z.coerce.number().int().min(0).default(DEFAULT_CHANNEL_PORT),
    CHANNEL_TLS_CERT: z.string().min(1).optional(),
    CHANNEL_TLS_KEY: z.string().min(1).optional(),
    CHANNEL_TLS_CA: z.string().min(1).optional(),
    LOG_LEVEL: z.string().default('info'),
    DATABASE_URL: z.string().min(1).optional(),
    OIDC_ISSUER: z.string().min(1).optional(),
    OIDC_AUDIENCE: z.string().min(1).optional(),
    OIDC_DISCOVERY_URL: z.preprocess(
      (v) => (v === '' ? undefined : v),
      z.string().min(1).optional(),
    ),
    REGISTRY_URL: z.string().min(1).optional(),
    WEB_ORIGIN: z.string().min(1).optional(),
  })
  .superRefine((c, ctx) => {
    if (process.env.NODE_ENV !== 'production') return;
    for (const key of REQUIRED_IN_PRODUCTION) {
      if (c[key] === undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required in production` });
      }
    }
    // Anything but https:// (HTTP://, scheme-less host:port) would build a plaintext client.
    if (c.REGISTRY_URL !== undefined && !c.REGISTRY_URL.startsWith('https://')) {
      ctx.addIssue({
        code: 'custom',
        path: ['REGISTRY_URL'],
        message: 'REGISTRY_URL must be https:// in production',
      });
    }
  })
  .superRefine((c, ctx) => {
    // OIDC discovery and keys are fetched from these; plaintext only on a deliberate opt-in.
    if (process.env.NODE_ENV !== 'production') return;
    if (process.env.OIDC_ALLOW_INSECURE_HTTP === '1') return;
    for (const key of ['OIDC_ISSUER', 'OIDC_DISCOVERY_URL'] as const) {
      const url = c[key];
      if (url !== undefined && !/^https:\/\//i.test(url)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} must be https:// in production (or set OIDC_ALLOW_INSECURE_HTTP=1 to accept plaintext deliberately)`,
        });
      }
    }
  });

/** Parsed event-ingestion configuration. */
export type Config = z.output<typeof configSchema>;
