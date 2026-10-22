import type { Logger } from './logger.js';

/** Explicit opt-in env var that permits plaintext and unauthenticated peers (dev/test only). */
export const INSECURE_DEV_AUTH_ENV = 'MAGNET_INSECURE_DEV_AUTH';

let warned = false;

/**
 * Whether insecure dev auth is on: only an exact `MAGNET_INSECURE_DEV_AUTH=1` enables it,
 * and never when NODE_ENV is production (fails closed).
 * @returns true when missing peer identity / TLS may be tolerated.
 */
export function insecureDevAuthEnabled(): boolean {
  return process.env[INSECURE_DEV_AUTH_ENV] === '1' && process.env.NODE_ENV !== 'production';
}

/**
 * Startup check: refuse to run when the opt-in is set in production, and log one loud
 * warning per process when it is on.
 * @param logger - logger used for the warning.
 * @throws Error when the opt-in is set while NODE_ENV is production.
 */
export function assertInsecureDevAuthAllowed(logger: Logger): void {
  if (process.env[INSECURE_DEV_AUTH_ENV] !== '1') return;
  if (process.env.NODE_ENV === 'production') {
    throw new Error(`${INSECURE_DEV_AUTH_ENV}=1 is not allowed when NODE_ENV is production`);
  }
  if (warned) return;
  warned = true;
  logger.warn(
    `${INSECURE_DEV_AUTH_ENV}=1: peer identity and TLS are NOT enforced. Never use outside local dev/test.`,
  );
}

/** Reset the once-per-process warning flag. For tests only. */
export function resetInsecureDevAuthWarning(): void {
  warned = false;
}
