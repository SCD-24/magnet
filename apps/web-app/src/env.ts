import { runtimeConfig } from './runtimeConfig';

export interface Env {
  oidcIssuer: string;
  oidcClientId: string;
  platformApiUrl: string;
  platformWsUrl: string;
  eventIngestionUrl: string;
  toolRequestUrl: string;
  appVersion: string | null;
  appBuiltAt: string | null;
}

const DEFAULT_TOOL_REQUEST_URL =
  'https://github.com/SCD-24/magnet/issues/new?template=tool-request.yml';

function orDefault(value: string | undefined, fallback: string): string {
  return value === undefined || value === '' ? fallback : value;
}

const UNKNOWN = 'unknown';

function orNull(value: string | undefined): string | null {
  return value === undefined || value === '' || value === UNKNOWN ? null : value;
}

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
