import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { channelMessageRequestSchema } from '@magnet/runtime-contracts';
import { httpPeerSpiffeId, sendJson, spiffeId } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { extractMentions, insertMessageEvent, parseBody } from './messages.js';

const HTTP_ACCEPTED = 202;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const ROUTE = '/v1/channel-messages';

/** Dependencies of the channel-messages handler. */
export interface ChannelMessagesDeps {
  pool: pg.Pool;
  logger: Logger;
  /** Permitted caller SPIFFE IDs; defaults to the channel-gateway. */
  allowedCallers?: string[];
}

function admit(req: IncomingMessage, res: ServerResponse, allowed: readonly string[]): boolean {
  const path = (req.url ?? '').split('?')[0];
  if (path !== ROUTE) {
    sendJson(res, HTTP_NOT_FOUND, { error: 'not_found' });
    return false;
  }
  if (req.method !== 'POST') {
    sendJson(res, HTTP_METHOD_NOT_ALLOWED, { error: 'method_not_allowed' });
    return false;
  }
  const peer = httpPeerSpiffeId(req);
  if (peer === undefined || !allowed.includes(peer)) {
    sendJson(res, HTTP_FORBIDDEN, { error: 'caller_not_allowed' });
    return false;
  }
  return true;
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
    const { userId, threadId, text, channel } = body;
    const payload = { threadId, text, mentions: extractMentions(text), channel };
    const eventId = await insertMessageEvent(deps.pool, userId, channel.kind, payload);
    deps.logger.info(
      { event: 'channel_message.accepted', eventId, userId, threadId, source: channel.kind },
      'channel message accepted',
    );
    sendJson(res, HTTP_ACCEPTED, { eventId });
  };
}
