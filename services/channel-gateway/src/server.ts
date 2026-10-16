import type { RequestListener } from 'node:http';
import {
  BodyTooLargeError,
  readJsonBody,
  requireHttpCaller,
  sendError,
  sendJson,
} from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import { WebhookRejected } from './adapters/types.js';
import type {
  AdapterMap,
  ApprovalAction,
  ChannelAdapter,
  InboundMessage,
} from './adapters/types.js';
import {
  HTTP_BAD_REQUEST,
  HTTP_NOT_FOUND,
  HTTP_OK,
  HTTP_UNAUTHORIZED,
  HTTP_UNAVAILABLE,
  MAX_BODY_BYTES,
  pathOf,
  readRawBody,
} from './http-utils.js';

/** Handles a verified inbound message or approval action (runs after the provider is acked). */
export type InboundHandler = (
  adapter: ChannelAdapter,
  event: InboundMessage | ApprovalAction,
) => Promise<void>;

/** Handles a decoded /internal/notify body. */
export type NotifyHandler = (body: unknown) => Promise<{ status: number; body: unknown }>;

/** Dependencies of the public webhook handler. */
export interface WebhookContext {
  adapters: AdapterMap;
  inbound: InboundHandler;
  logger: Logger;
}

/** Dependencies of the internal notify handler. */
export interface InternalContext {
  allowedCallers: readonly string[];
  notify: NotifyHandler;
}

const WEBHOOK_PATH = /^\/channels\/([^/]+)\/webhook$/;
const NOTIFY_PATH = '/internal/notify';

function matchAdapter(adapters: AdapterMap, path: string): ChannelAdapter | undefined {
  const channel = WEBHOOK_PATH.exec(path)?.[1];
  if (channel === undefined || !Object.hasOwn(adapters, channel)) return undefined;
  return adapters[channel as keyof AdapterMap];
}

async function verifyStatus(
  adapter: ChannelAdapter,
  req: Parameters<ChannelAdapter['verify']>[0],
  raw: Buffer,
): Promise<number> {
  try {
    return (await adapter.verify(req, raw)) ? HTTP_OK : HTTP_UNAUTHORIZED;
  } catch (err) {
    return err instanceof WebhookRejected ? err.status : HTTP_UNAUTHORIZED;
  }
}

function dispatch(
  ctx: WebhookContext,
  adapter: ChannelAdapter,
  event: InboundMessage | ApprovalAction,
): void {
  ctx.inbound(adapter, event).catch((err: unknown) => {
    ctx.logger.error(
      { event: 'inbound.failed', channel: adapter.kind, type: event.type, err: String(err) },
      'inbound handling failed',
    );
  });
}

/**
 * Public handler for POST /channels/:channel/webhook.
 * The provider is answered before downstream work starts.
 * @param ctx - adapters, inbound handler, logger.
 */
export function createWebhookHandler(ctx: WebhookContext): RequestListener {
  return async (req, res) => {
    const adapter = req.method === 'POST' ? matchAdapter(ctx.adapters, pathOf(req)) : undefined;
    if (adapter === undefined) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
    const raw = await readRawBody(req, MAX_BODY_BYTES);
    const status = await verifyStatus(adapter, req, raw);
    if (status !== HTTP_OK) {
      return status === HTTP_UNAUTHORIZED
        ? sendError(res, status, 'unauthorized', 'authentication required')
        : sendError(res, status, 'rejected', 'request rejected');
    }
    const parsed = await Promise.resolve()
      .then(() => adapter.parse(req, raw))
      .catch((err: unknown) => (err instanceof WebhookRejected ? err : undefined));
    if (parsed instanceof WebhookRejected)
      return sendError(res, parsed.status, 'rejected', 'request rejected');
    if (parsed === undefined) {
      return sendError(res, HTTP_BAD_REQUEST, 'bad_request', 'bad request');
    }
    sendJson(res, HTTP_OK, parsed?.type === 'challenge' ? parsed.body : { ok: true });
    if (parsed !== null && parsed.type !== 'challenge') dispatch(ctx, adapter, parsed);
  };
}

async function readNotifyBody(req: Parameters<RequestListener>[0]): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    return undefined;
  }
}

/**
 * Internal mTLS handler for POST /internal/notify (allowed callers only).
 * @param ctx - allowed SPIFFE ids and the notify handler.
 */
export function createInternalHandler(ctx: InternalContext): RequestListener {
  return async (req, res) => {
    if (req.method !== 'POST' || pathOf(req) !== NOTIFY_PATH) {
      return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
    }
    if (!requireHttpCaller(req, res, ctx.allowedCallers)) return;
    const result = await ctx.notify(await readNotifyBody(req));
    sendJson(res, result.status, result.body);
  };
}

/** Notify handler used when the gateway is not fully configured. */
export const unavailableNotify: NotifyHandler = () =>
  Promise.resolve({
    status: HTTP_UNAVAILABLE,
    body: { code: 'not_configured', message: 'gateway not configured' },
  });
