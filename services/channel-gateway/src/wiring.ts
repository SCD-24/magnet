import type { Logger } from '@magnet/service-kit';
import { createEmailAdapter } from './adapters/email.js';
import { createSlackAdapter } from './adapters/slack.js';
import { createSmsAdapter } from './adapters/sms.js';
import { createTeamsAdapter } from './adapters/teams.js';
import type { AdapterMap, ChannelAdapter } from './adapters/types.js';
import type { Clients } from './clients.js';
import type { Config } from './config.js';
import { enabledChannels } from './config.js';
import { createInboundHandler } from './inbound.js';
import { createNotifyHandler } from './notify.js';
import type { InboundHandler, NotifyHandler } from './server.js';

function teamsAdapter(c: Config): ChannelAdapter {
  const hosts = (c.TEAMS_SERVICE_URL_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
  return createTeamsAdapter({
    appId: c.TEAMS_APP_ID ?? '',
    appPassword: c.TEAMS_APP_PASSWORD ?? '',
    serviceUrlHosts: hosts.length > 0 ? hosts : undefined,
  });
}

function slackAdapter(c: Config): ChannelAdapter {
  return createSlackAdapter({
    signingSecret: c.SLACK_SIGNING_SECRET ?? '',
    botToken: c.SLACK_BOT_TOKEN ?? '',
  });
}

function emailAdapter(c: Config, logger: Logger): ChannelAdapter {
  return createEmailAdapter({
    signingKey: c.MAILGUN_SIGNING_KEY ?? '',
    smtpUrl: c.SMTP_URL ?? '',
    from: c.EMAIL_FROM ?? '',
    logger,
  });
}

function smsAdapter(c: Config): ChannelAdapter {
  return createSmsAdapter({
    authToken: c.TWILIO_AUTH_TOKEN ?? '',
    accountSid: c.TWILIO_ACCOUNT_SID ?? '',
    from: c.TWILIO_FROM ?? '',
    publicBaseUrl: c.PUBLIC_BASE_URL ?? '',
  });
}

/**
 * Build the adapters whose secrets are all configured.
 * @param c - parsed configuration.
 * @param logger - service logger.
 */
export function buildAdapters(c: Config, logger: Logger): AdapterMap {
  const adapters: AdapterMap = {};
  for (const kind of enabledChannels(c)) {
    if (kind === 'slack') adapters.slack = slackAdapter(c);
    else if (kind === 'teams') adapters.teams = teamsAdapter(c);
    else if (kind === 'email') adapters.email = emailAdapter(c, logger);
    else adapters.sms = smsAdapter(c);
  }
  return adapters;
}

/**
 * Wire the inbound and notify pipelines.
 * @param c - parsed configuration.
 * @param clients - downstream clients.
 * @param adapters - enabled adapters.
 * @param logger - service logger.
 */
export function buildHandlers(
  c: Config,
  clients: Clients,
  adapters: AdapterMap,
  logger: Logger,
): { inbound: InboundHandler; notify: NotifyHandler } {
  return {
    inbound: createInboundHandler({ clients, logger, webAppUrl: c.WEB_APP_URL }),
    notify: createNotifyHandler({
      adapters,
      links: clients.links,
      logger,
      webAppUrl: c.WEB_APP_URL,
    }),
  };
}
