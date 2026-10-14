import { z } from 'zod';

/** Default HTTP port for platform-api. */
export const DEFAULT_PORT = 4000;

/**
 * Environment schema for platform-api. DATABASE_URL (dev login role `magnet_platform_api`),
 * OIDC_ISSUER, OIDC_AUDIENCE, REGISTRY_URL and WEB_ORIGIN are optional in dev/test and
 * required when NODE_ENV is production (enforced by `start`).
 */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().optional(),
  OIDC_ISSUER: z.string().optional(),
  OIDC_AUDIENCE: z.string().optional(),
  REGISTRY_URL: z.string().optional(),
  WEB_ORIGIN: z.string().optional(),
});

/** Parsed platform-api configuration. */
export type Config = z.output<typeof configSchema>;

/** Config keys that must be set in production. */
export const REQUIRED_IN_PRODUCTION = [
  'DATABASE_URL',
  'OIDC_ISSUER',
  'OIDC_AUDIENCE',
  'REGISTRY_URL',
  'WEB_ORIGIN',
] as const;
