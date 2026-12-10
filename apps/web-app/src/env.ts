import { runtimeConfig } from './runtimeConfig';

/** Configuration read from /config.js (written when the container starts) or, failing that, VITE_* build variables. */
export interface Env {
  oidcIssuer: string;
  oidcClientId: string;
  platformApiUrl: string;
  platformWsUrl: string;
  eventIngestionUrl: string;
  /** Where the Tools page's "Request a tool" link goes. */
  toolRequestUrl: string;
  /** This build's version; null when unset, empty or `unknown`. */
  appVersion: string | null;
  /** When this build was made (ISO 8601); null when unset, empty or `unknown`. */
  appBuiltAt: string | null;
}

/** Used when VITE_TOOL_REQUEST_URL is unset or empty. */
const DEFAULT_TOOL_REQUEST_URL =
  'https://github.com/SCD-24/magnet/issues/new?template=tool-request.yml';

/** `value`, or `fallback` when it is unset or empty (a blank build arg counts as unset). */
function orDefault(value: string | undefined, fallback: string): string {
  return value === undefined || value === '' ? fallback : value;
}

/** Placeholder a build arg carries when it has no value. */
const UNKNOWN = 'unknown';

/** `value`, or null when it is unset, empty or `unknown`. */
function orNull(value: string | undefined): string | null {
  return value === undefined || value === '' || value === UNKNOWN ? null : value;
}

/**
 * Reads every VITE_* variable: the runtime config first, then the build-time values. This is the only
 * module that touches import.meta.env, so tests mock it with jest.mock('./env').
 * @returns the typed environment.
 */
export function getEnv(): Env {
  const env = { ...import.meta.env, ...runtimeConfig() };
  return {
    oidcIssuer: env.VITE_OIDC_ISSUER ?? '',
    oidcClientId: env.VITE_OIDC_CLIENT_ID ?? '',
    platformApiUrl: env.VITE_PLATFORM_API_URL ?? '',
    platformWsUrl: env.VITE_PLATFORM_WS_URL ?? '',
    eventIngestionUrl: env.VITE_EVENT_INGESTION_URL ?? '',
    toolRequestUrl: orDefault(env.VITE_TOOL_REQUEST_URL, DEFAULT_TOOL_REQUEST_URL),
    appVersion: orNull(env.VITE_APP_VERSION),
    appBuiltAt: orNull(env.VITE_APP_BUILT_AT),
  };
}
