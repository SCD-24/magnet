/** Build-time configuration read from VITE_* variables. */
export interface Env {
  oidcIssuer: string;
  oidcClientId: string;
  platformApiUrl: string;
  platformWsUrl: string;
  eventIngestionUrl: string;
}

/**
 * Reads every VITE_* variable. This is the only module that touches import.meta.env,
 * so tests mock it with jest.mock('./env').
 * @returns the typed environment.
 */
export function getEnv(): Env {
  const env = import.meta.env;
  return {
    oidcIssuer: env.VITE_OIDC_ISSUER ?? '',
    oidcClientId: env.VITE_OIDC_CLIENT_ID ?? '',
    platformApiUrl: env.VITE_PLATFORM_API_URL ?? '',
    platformWsUrl: env.VITE_PLATFORM_WS_URL ?? '',
    eventIngestionUrl: env.VITE_EVENT_INGESTION_URL ?? '',
  };
}
