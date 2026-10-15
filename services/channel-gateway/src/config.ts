import { z } from 'zod';
import type { ChannelKind } from '@magnet/runtime-contracts';

/** Default HTTP port for channel-gateway. */
export const DEFAULT_PORT = 4020;
/** Default port of the internal mTLS server (POST /internal/notify). */
export const DEFAULT_INTERNAL_PORT = 4021;

/** Optional string; blank values count as unset. */
const optionalString = z
  .string()
  .transform((v) => v.trim() || undefined)
  .optional();

/** Environment schema for channel-gateway. */
export const configSchema = z.object({
  PORT: z.coerce.number().int().min(0).default(DEFAULT_PORT),
  INTERNAL_PORT: z.coerce.number().int().min(0).default(DEFAULT_INTERNAL_PORT),
  LOG_LEVEL: z.string().default('info'),
  SLACK_SIGNING_SECRET: optionalString,
  SLACK_BOT_TOKEN: optionalString,
  TEAMS_APP_ID: optionalString,
  TEAMS_APP_PASSWORD: optionalString,
  /** Comma-separated allowed Teams serviceUrl hosts (`*.x` wildcards); default Bot Framework hosts. */
  TEAMS_SERVICE_URL_HOSTS: optionalString,
  MAILGUN_SIGNING_KEY: optionalString,
  SMTP_URL: optionalString,
  EMAIL_FROM: optionalString,
  TWILIO_AUTH_TOKEN: optionalString,
  TWILIO_ACCOUNT_SID: optionalString,
  TWILIO_FROM: optionalString,
  PUBLIC_BASE_URL: optionalString,
  WEB_APP_URL: optionalString,
  INGESTION_URL: optionalString,
  REGISTRY_URL: optionalString,
  GUARD_URL: optionalString,
  GATEWAY_TLS_CERT: optionalString,
  GATEWAY_TLS_KEY: optionalString,
  GATEWAY_TLS_CA: optionalString,
});

/** Parsed channel-gateway configuration. */
export type Config = z.output<typeof configSchema>;

function allSet(...values: (string | undefined)[]): boolean {
  return values.every((v) => v !== undefined);
}

/**
 * Channels whose secrets are all configured.
 * @param c - parsed configuration.
 * @returns enabled channel kinds.
 */
export function enabledChannels(c: Config): ChannelKind[] {
  const enabled: [ChannelKind, boolean][] = [
    ['slack', allSet(c.SLACK_SIGNING_SECRET, c.SLACK_BOT_TOKEN)],
    ['teams', allSet(c.TEAMS_APP_ID, c.TEAMS_APP_PASSWORD)],
    ['email', allSet(c.MAILGUN_SIGNING_KEY, c.SMTP_URL, c.EMAIL_FROM)],
    ['sms', allSet(c.TWILIO_AUTH_TOKEN, c.TWILIO_ACCOUNT_SID, c.TWILIO_FROM, c.PUBLIC_BASE_URL)],
  ];
  return enabled.filter(([, on]) => on).map(([kind]) => kind);
}
