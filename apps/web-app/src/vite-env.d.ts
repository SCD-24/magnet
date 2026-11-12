/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_OIDC_ISSUER?: string;
  readonly VITE_OIDC_CLIENT_ID?: string;
  readonly VITE_PLATFORM_API_URL?: string;
  readonly VITE_PLATFORM_WS_URL?: string;
  readonly VITE_EVENT_INGESTION_URL?: string;
  readonly VITE_TOOL_REQUEST_URL?: string;
  readonly VITE_APP_VERSION?: string;
  readonly VITE_APP_BUILT_AT?: string;
}
