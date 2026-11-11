import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { channelMessageRequestSchema } from '@magnet/runtime-contracts';
import type { ChannelMessageRequest } from '@magnet/runtime-contracts';
import { httpPeerSpiffeId, sendError, sendJson, spiffeId } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { extractMentions, insertMessageEvent, parseBody } from './messages.js';

const HTTP_ACCEPTED = 202;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_SERVICE_UNAVAILABLE = 503;
const ROUTE = '/v1/channel-messages';

/** Dependencies of the channel-messages handler. */
export interface ChannelMessagesDeps {
  pool: pg.Pool;
  logger: Logger;
  /** Registry account-status lookup; any status other than exactly `approved` is refused. */
  users: { getAccountStatus(req: { userId: string }): Promise<{ status: string }> };
  /** Permitted caller SPIFFE IDs; defaults to the channel-gateway. */
  allowedCallers?: string[];
}

function admit(req: IncomingMessage, res: ServerResponse, allowed: readonly string[]): boolean {
  const path = (req.url ?? '').split('?')[0];
  if (path !== ROUTE) {
    sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
    return false;
  }
  if (req.method !== 'POST') {
    sendError(res, HTTP_METHOD_NOT_ALLOWED, 'method_not_allowed', 'method not allowed');
    return false;
  }
  const peer = httpPeerSpiffeId(req);
  if (peer === undefined || !allowed.includes(peer)) {
    sendError(res, HTTP_FORBIDDEN, 'caller_not_allowed', 'caller not allowed');
    return false;
  }
  return true;
}

/** Look up the account status; sends 503 and returns undefined when the lookup fails. */
async function lookupStatus(
  deps: ChannelMessagesDeps,
  res: ServerResponse,
  userId: string,
): Promise<string | undefined> {
  try {
    return (await deps.users.getAccountStatus({ userId })).status;
  } catch (err) {
    deps.logger.error(
      { event: 'channel_message.status_lookup_failed', userId, err },
      'lookup failed',
    );
    sendError(res, HTTP_SERVICE_UNAVAILABLE, 'registry_unavailable', 'account lookup unavailable');
    return undefined;
  }
}

/** Insert the message event, log it and respond 202. */
async function accept(
  deps: ChannelMessagesDeps,
  res: ServerResponse,
  body: ChannelMessageRequest,
): Promise<void> {
  const { userId, threadId, text, channel } = body;
  const payload = { threadId, text, mentions: extractMentions(text), channel };
  const eventId = await insertMessageEvent(deps.pool, userId, channel.kind, payload);
  deps.logger.info(
    { event: 'channel_message.accepted', eventId, userId, threadId, source: channel.kind },
    'channel message accepted',
  );
  sendJson(res, HTTP_ACCEPTED, { eventId });
}

/**
 * Create the request listener serving POST /v1/channel-messages (mTLS callers only).
 * @param deps - pool, logger and optional allowed caller SPIFFE IDs.
 * @returns a RequestListener.
 */
export function createChannelMessagesHandler(deps: ChannelMessagesDeps): RequestListener {
  const allowed = deps.allowedCallers ?? [spiffeId('channel-gateway')];
  return async (req, res) => {
    if (!admit(req, res, allowed)) return;
    const body = await parseBody(req, res, channelMessageRequestSchema);
    if (body === undefined) return;
    const status = await lookupStatus(deps, res, body.userId);
    if (status === undefined) return;
    if (status !== 'approved') {
      const error = status === 'rejected' ? 'account_rejected' : 'account_pending';
      sendJson(res, HTTP_FORBIDDEN, { error });
      return;
    }
    await accept(deps, res, body);
  };
}
