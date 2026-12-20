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
  'licenseKey',
  'cookie',
  'Cookie',
  'set-cookie',
];
const PREFIXES = ['', '*.', '*.*.', '*.*.*.', 'req.headers.', 'res.headers.'];
const REDACT_CENSOR = '[Redacted]';

const REDACT_PATHS = PREFIXES.flatMap((prefix) => SENSITIVE_KEYS.map((key) => `${prefix}${key}`));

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
