import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  PutModelProviderAuthMode,
  PutWebSearchApiKeyRequest,
  WEB_SEARCH_CONNECTION,
  WEB_SEARCH_DELETE_STATUS,
} from '@magnet/api-contract';
import type { WebSearchStatus } from '@magnet/api-contract';
import type { ProviderConnections } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';

/** Dependencies of the model-provider endpoints. */
export interface ModelProvidersDeps {
  /** ProviderConnections client; absent when MODEL_GATEWAY_URL is unset (routes answer 503). */
  providerConnections?: Client<typeof ProviderConnections> | undefined;
  /** WEB_SEARCH_PROVIDER; unset or empty means web search is not available here. */
  webSearchProvider?: string | undefined;
}

/** Providers listed by GET /v1/model-providers, in order. */
export const MODEL_PROVIDER_NAMES = ['anthropic', 'openai', 'openrouter', 'gemini'] as const;

interface Ctx {
  client: Client<typeof ProviderConnections>;
  userId: string;
  provider: string;
  webSearchProvider: string | undefined;
  req: IncomingMessage;
  res: ServerResponse;
}

type Handler = (ctx: Ctx) => Promise<void>;

interface ConnectionLike {
  provider: string;
  authKind: string;
  keyHint: string;
  connectedAt: string;
  status: string;
  hasApiKey: boolean;
  hasSubscription: boolean;
  authMode: string;
}

const HTTP_OK = 200;
const HTTP_NO_CONTENT = WEB_SEARCH_DELETE_STATUS;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 8192;
const MAX_SECRET_LEN = 4096;
/** Providers that take an API key only: no subscription sign-in is ever offered. */
const NO_SUBSCRIPTION: readonly string[] = ['openrouter', 'gemini'];
const AUTH_MODES: readonly string[] = ['api_key', 'subscription'];
const CODE_SHAPE = /^[a-z][a-z_]{0,63}$/;
const ROOT = /^\/v1\/model-providers$/;
const ROUTE =
  /^\/v1\/model-providers\/(?<name>[^/]+?)(?<action>\/api-key|\/subscription\/start|\/subscription\/complete|\/auth-mode)?$/;

export { WEB_SEARCH_CONNECTION };

const providerSchema = z.enum([...MODEL_PROVIDER_NAMES, WEB_SEARCH_CONNECTION]);
const apiKeyBody = z.object({ apiKey: z.string().min(1).max(MAX_SECRET_LEN) });
const codeBody = z.object({ code: z.string().min(1).max(MAX_SECRET_LEN) });

const ACTIONS: Record<string, [string, Handler]> = {
  'PUT /api-key': ['PUT', putKey],
  'POST /subscription/start': ['POST', startLink],
  'POST /subscription/complete': ['POST', completeLink],
  'PUT /auth-mode': ['PUT', putAuthMode],
};

/**
 * Whether the request targets a model-provider route.
 * @param method - HTTP method.
 * @param path - URL pathname.
 */
export function isModelProviderRoute(method: string | undefined, path: string): boolean {
  if (ROOT.test(path)) return method === 'GET';
  const m = ROUTE.exec(path)?.groups;
  if (m === undefined) return false;
  if (m.action === undefined) return method === 'DELETE';
  return `${method} ${m.action}` in ACTIONS;
}

function bad(res: ServerResponse, code: string): void {
  sendError(res, HTTP_BAD_REQUEST, code, code.replace(/_/g, ' '));
}

function gatewayCode(err: ConnectError, fallback: string): string {
  return CODE_SHAPE.test(err.rawMessage) ? err.rawMessage : fallback;
}

function fail(res: ServerResponse, err: unknown): void {
  const c = err instanceof ConnectError ? err : undefined;
  if (c?.code === Code.InvalidArgument) {
    const code = gatewayCode(c, 'invalid_request');
    return sendError(res, HTTP_BAD_REQUEST, code, code.replace(/_/g, ' '));
  }
  if (c?.code === Code.FailedPrecondition) {
    const code = gatewayCode(c, 'precondition_failed');
    return sendError(res, HTTP_CONFLICT, code, code.replace(/_/g, ' '));
  }
  if (c?.code === Code.Unavailable) {
    return sendError(res, HTTP_UNAVAILABLE, 'unavailable', 'model gateway unavailable');
  }
  sendError(res, HTTP_BAD_GATEWAY, 'bad_gateway', 'model gateway error');
}

function toRow(
  provider: string,
  conn: ConnectionLike | undefined,
  subscriptionAvailable?: boolean,
): Record<string, unknown> {
  const sub = subscriptionAvailable === undefined ? {} : { subscriptionAvailable };
  if (conn === undefined) {
    const empty = {
      ...{ authKind: null, keyHint: null, status: null, connectedAt: null },
      ...{ hasApiKey: false, hasSubscription: false, authMode: null },
    };
    return { provider, connected: false, ...empty, ...sub };
  }
  const { authKind, keyHint, status, connectedAt, hasApiKey, hasSubscription } = conn;
  const authMode = AUTH_MODES.includes(conn.authMode) ? conn.authMode : null;
  const stored = { authKind, keyHint, status, connectedAt, hasApiKey, hasSubscription, authMode };
  return { provider, connected: true, ...stored, ...sub };
}

/**
 * Build the complete row (incl. subscriptionAvailable) for the ctx provider. Model providers take
 * the row from the fresh list (the write RPCs do not set hasApiKey/hasSubscription/authMode); the
 * web-search credential handle keeps the written connection.
 * @param ctx - request context.
 * @param written - connection returned by the write RPC.
 */
async function fullRow(
  ctx: Ctx,
  written: ConnectionLike | undefined,
): Promise<Record<string, unknown>> {
  const r = await ctx.client.listConnections({ userId: ctx.userId });
  const conn =
    ctx.provider === WEB_SEARCH_CONNECTION
      ? written
      : r.connections.find((c) => c.provider === ctx.provider);
  return toRow(ctx.provider, conn, subscriptionOffered(ctx.provider, r.subscriptionProviders));
}

/** Whether the gateway offers subscription sign-in for the provider (never openrouter, gemini or web-search). */
function subscriptionOffered(provider: string, subscriptionProviders: string[]): boolean {
  return (
    !NO_SUBSCRIPTION.includes(provider) &&
    provider !== WEB_SEARCH_CONNECTION &&
    subscriptionProviders.includes(provider)
  );
}

/**
 * Web search status: whether the deployment can serve web search, and whether the caller stored
 * a key (only its hint is ever returned). Only reached with the model-gateway client (no client =>
 * 503), so `available` means provider set AND credential client present; compose/helm give
 * agent-runtime the same provider and MODEL_GATEWAY_URL (checked in infra/compose.test.ts).
 */
function webSearchStatus(ctx: Ctx, conns: ConnectionLike[]): WebSearchStatus {
  const conn = conns.find((c) => c.provider === WEB_SEARCH_CONNECTION);
  return {
    available: ctx.webSearchProvider !== undefined && ctx.webSearchProvider !== '',
    connected: conn !== undefined,
    keyHint: conn?.keyHint ?? null,
  };
}

async function list(ctx: Ctx): Promise<void> {
  const r = await ctx.client.listConnections({ userId: ctx.userId });
  const providers = MODEL_PROVIDER_NAMES.map((p) =>
    toRow(
      p,
      r.connections.find((c) => c.provider === p),
      subscriptionOffered(p, r.subscriptionProviders),
    ),
  );
  sendJson(ctx.res, HTTP_OK, { providers, webSearch: webSearchStatus(ctx, r.connections) });
}

async function putKey(ctx: Ctx): Promise<void> {
  const schema: z.ZodType<{ apiKey: string }> =
    ctx.provider === WEB_SEARCH_CONNECTION ? PutWebSearchApiKeyRequest : apiKeyBody;
  const raw = await readJsonOr413(ctx.req, ctx.res, MAX_BODY_BYTES);
  if (raw === null) return;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return bad(ctx.res, 'invalid_body');
  const { userId, provider } = ctx;
  const r = await ctx.client.putApiKey({ userId, provider, apiKey: parsed.data.apiKey });
  sendJson(ctx.res, HTTP_OK, await fullRow(ctx, r.connection));
}

async function startLink(ctx: Ctx): Promise<void> {
  if (ctx.provider === WEB_SEARCH_CONNECTION) return bad(ctx.res, 'subscription_not_supported');
  const { userId, provider } = ctx;
  const r = await ctx.client.startSubscriptionLink({ userId, provider });
  sendJson(ctx.res, HTTP_OK, { authorizeUrl: r.authorizeUrl });
}

async function completeLink(ctx: Ctx): Promise<void> {
  if (ctx.provider === WEB_SEARCH_CONNECTION) return bad(ctx.res, 'subscription_not_supported');
  const raw = await readJsonOr413(ctx.req, ctx.res, MAX_BODY_BYTES);
  if (raw === null) return;
  const parsed = codeBody.safeParse(raw);
  if (!parsed.success) return bad(ctx.res, 'invalid_body');
  const { userId, provider } = ctx;
  const r = await ctx.client.completeSubscriptionLink({ userId, provider, code: parsed.data.code });
  sendJson(ctx.res, HTTP_OK, await fullRow(ctx, r.connection));
}

/** PUT /v1/model-providers/:provider/auth-mode: switch the caller's credential mode, return the row. */
async function putAuthMode(ctx: Ctx): Promise<void> {
  if (ctx.provider === WEB_SEARCH_CONNECTION) return bad(ctx.res, 'invalid_provider');
  const raw = await readJsonOr413(ctx.req, ctx.res, MAX_BODY_BYTES);
  if (raw === null) return;
  const parsed = PutModelProviderAuthMode.safeParse(raw);
  if (!parsed.success) return bad(ctx.res, 'invalid_body');
  const { userId, provider } = ctx;
  await ctx.client.setAuthMode({ userId, provider, authMode: parsed.data.authMode });
  const r = await ctx.client.listConnections({ userId });
  const conn = r.connections.find((c) => c.provider === provider);
  sendJson(
    ctx.res,
    HTTP_OK,
    toRow(provider, conn, subscriptionOffered(provider, r.subscriptionProviders)),
  );
}

async function remove(ctx: Ctx): Promise<void> {
  await ctx.client.deleteConnection({ userId: ctx.userId, provider: ctx.provider });
  ctx.res.statusCode = HTTP_NO_CONTENT;
  ctx.res.end();
}

function pick(req: IncomingMessage, path: string): [Handler, string] | undefined {
  if (ROOT.test(path)) return [list, ''];
  const m = ROUTE.exec(path)?.groups;
  if (m === undefined) return undefined;
  const name = m.name ?? '';
  if (m.action === undefined) return [remove, name];
  const action = ACTIONS[`${req.method} ${m.action}`];
  return action === undefined ? undefined : [action[1], name];
}

/**
 * Handle a model-provider route (already matched with {@link isModelProviderRoute}).
 * @param deps - ProviderConnections client.
 * @param userId - authenticated caller; the only source of the user id.
 * @param req - request.
 * @param path - URL pathname.
 * @param res - response.
 */
export async function handleModelProviders(
  deps: ModelProvidersDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const hit = pick(req, path);
  if (hit === undefined) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
  const client = deps.providerConnections;
  if (client === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'unavailable', 'model gateway not configured');
  }
  const provider =
    hit[1] === '' ? { success: true as const, data: '' } : providerSchema.safeParse(hit[1]);
  if (!provider.success) return bad(res, 'invalid_provider');
  try {
    const { webSearchProvider } = deps;
    await hit[0]({ client, userId, provider: provider.data, webSearchProvider, req, res });
  } catch (err) {
    fail(res, err);
  }
}
