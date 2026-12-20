import type { Logger } from './logger.js';

export const INSECURE_DEV_AUTH_ENV = 'MAGNET_INSECURE_DEV_AUTH';

let warned = false;

export function insecureDevAuthEnabled(): boolean {
  return process.env[INSECURE_DEV_AUTH_ENV] === '1' && process.env.NODE_ENV !== 'production';
}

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

export function resetInsecureDevAuthWarning(): void {
  warned = false;
}
