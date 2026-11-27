import { pino } from 'pino';
import type { DestinationStream, Logger } from 'pino';

export type { Logger };

const SENSITIVE_KEYS = [
  'authorization',
  'Authorization',
  'password',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  // The license key (#977). Not bare `key`: shared-files logs the object-storage key of a file.
  'licenseKey',
  'cookie',
  'Cookie',
  'set-cookie',
];
const PREFIXES = ['', '*.', '*.*.', '*.*.*.', 'req.headers.', 'res.headers.'];
const REDACT_CENSOR = '[Redacted]';

const REDACT_PATHS = PREFIXES.flatMap((prefix) => SENSITIVE_KEYS.map((key) => `${prefix}${key}`));

/**
 * Create a structured JSON logger for a service.
 * @param service - service name added to every line.
 * @param level - pino log level.
 * @param destination - optional output stream (defaults to stdout).
 * @returns a pino logger with sensitive fields redacted.
 */
export function createLogger(
  service: string,
  level: string,
  destination?: DestinationStream,
): Logger {
  return pino(
    {
      level,
      base: { service },
      redact: { paths: REDACT_PATHS, censor: REDACT_CENSOR },
    },
    destination,
  );
}
