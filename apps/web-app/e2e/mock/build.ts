/**
 * The build the e2e web app is given (VITE_APP_VERSION / VITE_APP_BUILT_AT in playwright.config.ts).
 * GET /v1/me reports the same build by default, so no version banner shows unless a spec overrides it.
 */
export const E2E_APP_VERSION = 'e2e-1.0.0';
/** Build time of the e2e web app, ISO 8601 UTC. */
export const E2E_APP_BUILT_AT = '2026-01-15T12:00:00.000Z';
