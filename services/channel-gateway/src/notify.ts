import type { Client } from '@connectrpc/connect';
import type { ChannelLinks } from '@magnet/guard-proto';
import { notifyRequestSchema } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import { ProviderError } from './adapters/types.js';
import type { AdapterMap, ChannelAdapter, RenderItem } from './adapters/types.js';
import {
  HTTP_BAD_GATEWAY,
  HTTP_BAD_REQUEST,
  HTTP_FORBIDDEN,
  HTTP_OK,
  HTTP_UNAVAILABLE,
  HTTP_UNPROCESSABLE,
} from './http-utils.js';
import type { NotifyHandler } from './server.js';

const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_SERVER_ERROR_MIN = 500;

type NotifyRequest = ReturnType<typeof notifyRequestSchema.parse>;

/** Dependencies of the notify pipeline. */
export interface NotifyDeps {
  adapters: AdapterMap;
  links?: Client<typeof ChannelLinks>;
  logger: Logger;
  /** Base of the approval links; the only origin a link may point at. */
  webAppUrl?: string;
}

/**
 * Items as adapters render them. The caller never supplies a link: an approval marked `webOnly`
 * gets `<webAppUrl>/?approval=<id>` built here from this service's own configuration. Without a
 * `webAppUrl` such an approval is sent as plain text, with no button and no code.
 * @param items - validated notify items.
 * @param webAppUrl - WEB_APP_URL of this service.
 */
export function withWebLinks(
  items: NotifyRequest['items'],
  webAppUrl: string | undefined,
): RenderItem[] {
  return items.map(({ approval, ...item }) => {
    if (approval === undefined) return item;
    const { webOnly, ...rest } = approval;
    if (webOnly !== true) return { ...item, approval: rest };
    if (webAppUrl === undefined) return item;
    const base = webAppUrl.replace(/\/$/, '');
    const link = `${base}/?approval=${encodeURIComponent(rest.approvalId)}`;
    return { ...item, approval: { ...rest, code: undefined, webLink: link } };
  });
}

const reply = (status: number, error?: string): { status: number; body: unknown } => ({
  status,
  body: error === undefined ? { ok: true } : { code: error, message: error.replaceAll('_', ' ') },
});

function providerStatus(err: unknown): number {
  if (
    err instanceof ProviderError &&
    err.status >= HTTP_CLIENT_ERROR_MIN &&
    err.status < HTTP_SERVER_ERROR_MIN
  ) {
    return HTTP_UNPROCESSABLE;
  }
  return HTTP_BAD_GATEWAY;
}

/**
 * SMS and email conversationRefs carry the recipient address, so it must be the checked identity.
 * Slack / Teams refs are opaque and are not cross-checked (see README).
 */
function refMatchesUser(d: {
  kind: string;
  conversationRef: string;
  externalUserId: string;
}): boolean {
  if (d.kind === 'sms') return d.conversationRef === d.externalUserId;
  if (d.kind !== 'email') return true;
  try {
    const { address } = JSON.parse(d.conversationRef) as { address?: unknown };
    return typeof address === 'string' && address.toLowerCase() === d.externalUserId.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Create the /internal/notify pipeline: validate, check destination ownership, render and send.
 * @param deps - adapters, registry client and logger.
 */
export function createNotifyHandler(deps: NotifyDeps): NotifyHandler {
  return async (body) => {
    const parsed = notifyRequestSchema.safeParse(body);
    if (!parsed.success) return reply(HTTP_BAD_REQUEST, 'invalid_request');
    const { destination } = parsed.data;
    const adapter = deps.adapters[destination.kind];
    if (adapter === undefined) return reply(HTTP_UNPROCESSABLE, 'channel_not_enabled');
    if (deps.links === undefined) return reply(HTTP_UNAVAILABLE, 'not_configured');
    const denied = await ownershipDenial(deps.links, parsed.data);
    if (denied !== undefined) return denied;
    return deliver(deps, adapter, parsed.data);
  };
}

async function ownershipDenial(
  links: Client<typeof ChannelLinks>,
  { userId, destination }: NotifyRequest,
): Promise<{ status: number; body: unknown } | undefined> {
  if (!refMatchesUser(destination)) return reply(HTTP_FORBIDDEN, 'destination_not_owned');
  const check = await links.checkDestination({
    userId,
    kind: destination.kind,
    externalUserId: destination.externalUserId,
  });
  return check.allowed ? undefined : reply(HTTP_FORBIDDEN, 'destination_not_owned');
}

async function deliver(
  deps: NotifyDeps,
  adapter: ChannelAdapter,
  { userId, agentId, destination, items }: NotifyRequest,
): Promise<{ status: number; body: unknown }> {
  try {
    await adapter.send(destination, adapter.render(withWebLinks(items, deps.webAppUrl)));
  } catch (err) {
    deps.logger.error(
      { event: 'notify.failed', channel: destination.kind, userId, agentId },
      'notify send failed',
    );
    return reply(providerStatus(err), 'provider_error');
  }
  return reply(HTTP_OK);
}
