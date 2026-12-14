import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { ChannelLinks } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';
import { sendUpstreamError } from './upstream-errors.js';
import { safeParseZod3Refined } from './validation.js';

/** ACR value that proves a recent step-up (WebAuthn) authentication. */
export const STEP_UP_ACR = 'stepup';

/**
 * Whether an authentication context class reference proves a recent step-up. Pure.
 * @param acr - the caller's `acr` claim.
 */
export function hasStepUp(acr: string | undefined): boolean {
  return acr === STEP_UP_ACR;
}

/**
 * Seconds a step-up stays fresh; mirrors policy-guard's `DEFAULT_STEP_UP_MAX_AGE_SECS`.
 * `infra/step-up-max-age.test.ts` pins both values (and the Keycloak realm's) to 300.
 */
export const STEP_UP_MAX_AGE_SECS = 300;
/** Clock skew tolerated for an `auth_time` in the future, in seconds. */
export const STEP_UP_MAX_SKEW_SECS = 60;

/**
 * Whether the caller stepped up recently: `acr` is the step-up value and `auth_time` is at most
 * `maxAgeSec` old (and no more than {@link STEP_UP_MAX_SKEW_SECS} in the future). Pure.
 * @param caller - the caller's `acr` and `auth_time` claims.
 * @param nowSec - current time, epoch seconds.
 * @param maxAgeSec - longest accepted age of the step-up, in seconds.
 */
export function hasFreshStepUp(
  caller: { acr?: string | undefined; authTime?: number | undefined },
  nowSec: number,
  maxAgeSec = STEP_UP_MAX_AGE_SECS,
): boolean {
  if (!hasStepUp(caller.acr)) return false;
  const at = caller.authTime;
  if (at === undefined || !Number.isFinite(at) || !Number.isFinite(nowSec)) return false;
  const age = nowSec - at;
  return age <= maxAgeSec && age >= -STEP_UP_MAX_SKEW_SECS;
}

/** Dependencies of the channel endpoints. */
export interface ChannelsDeps {
  /** Registry ChannelLinks client; absent when REGISTRY_MTLS_URL is unset (routes answer 503). */
  channels?: Client<typeof ChannelLinks> | undefined;
}

/** The authenticated caller as far as channel routes care. */
export interface ChannelCaller {
  userId: string;
  acr?: string | undefined;
  authTime?: number | undefined;
}

interface Ctx {
  channels: Client<typeof ChannelLinks>;
  caller: ChannelCaller;
  req: IncomingMessage;
  res: ServerResponse;
  q: URLSearchParams;
}

type Handler = (ctx: Ctx, id: string) => Promise<void>;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_MANY = 429;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 4096;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;
const MAX_TOKEN_LEN = 512;
const MAX_TZ_LEN = 64;
const MAX_MINUTE = 1439;
const MIN_BATCH_SECS = 60;
const DEFAULT_BATCH_SECS = 900;
const MAX_BATCH_SECS = 86400;
const MS_PER_SEC = 1000;
const NS_PER_MS = 1_000_000;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

const code = z
  .string()
  .max(MAX_TOKEN_LEN)
  .transform((s) => s.replace(/[\s-]/g, '').toUpperCase())
  .pipe(z.string().regex(CODE));
const codeBody = z.object({ code });

function validZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const minute = z.number().int().min(0).max(MAX_MINUTE).nullable().optional();
const prefsBody = z.object({
  quietStartMin: minute,
  quietEndMin: minute,
  timezone: z.string().min(1).max(MAX_TZ_LEN).refine(validZone, 'invalid_timezone'),
  batchWindowSecs: z.number().int().min(MIN_BATCH_SECS).max(MAX_BATCH_SECS),
});
/** Quiet bounds are both set or both unset; run with zod 3's refinement rule. */
const quietTogether = z
  .object({ quietStartMin: z.unknown().optional(), quietEndMin: z.unknown().optional() })
  .refine((p) => (p.quietStartMin == null) === (p.quietEndMin == null), {
    error: 'quietStartMin and quietEndMin must be set together',
    path: ['quietStartMin'],
  });

const ROUTES: [string, RegExp, Handler][] = [
  ['GET', /^\/v1\/channel-identities$/, listIdentities],
  ['POST', /^\/v1\/channel-links\/preview$/, previewLink],
  ['POST', /^\/v1\/channel-links\/confirm$/, confirmLink],
  ['DELETE', /^\/v1\/channel-identities\/([^/]+)$/, unlinkIdentity],
  ['POST', /^\/v1\/channel-identities\/([^/]+)\/default$/, setDefault],
  ['GET', /^\/v1\/agents\/([^/]+)\/notification-prefs$/, getPrefs],
  ['PUT', /^\/v1\/agents\/([^/]+)\/notification-prefs$/, putPrefs],
];

function find(method: string | undefined, path: string): [Handler, string] | undefined {
  for (const [m, re, handler] of ROUTES) {
    const hit = m === method ? re.exec(path) : null;
    if (hit !== null) return [handler, hit[1] ?? ''];
  }
  return undefined;
}

/**
 * Whether the request targets a channel-link route.
 * @param method - HTTP method.
 * @param path - URL pathname.
 */
export function isChannelRoute(method: string | undefined, path: string): boolean {
  return find(method, path) !== undefined;
}

function fail(res: ServerResponse, err: unknown): void {
  if (err instanceof ConnectError) {
    const c = err.code;
    if (c === Code.NotFound) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
    if (c === Code.InvalidArgument) return sendError(res, HTTP_BAD_REQUEST, 'invalid', 'invalid');
    if (c === Code.ResourceExhausted) {
      return sendError(res, HTTP_TOO_MANY, 'rate_limited', 'rate limited');
    }
    if (c === Code.AlreadyExists) {
      return sendError(res, HTTP_CONFLICT, 'already_linked', 'already linked');
    }
    if (c === Code.FailedPrecondition && err.rawMessage === 'code_expired') {
      return sendError(res, HTTP_CONFLICT, 'code_expired', 'code expired');
    }
  }
  sendUpstreamError(res, err, 'registry_unavailable');
}

function body(ctx: Ctx): Promise<unknown> {
  return readJsonOr413(ctx.req, ctx.res, MAX_BODY_BYTES);
}

function bad(res: ServerResponse, code: string, fields?: unknown): void {
  const extra = fields === undefined ? undefined : { fields };
  sendError(res, HTTP_BAD_REQUEST, code, code.replace(/_/g, ' '), extra);
}

function toDate(ts: { seconds: bigint; nanos: number } | undefined): string | null {
  if (ts === undefined) return null;
  return new Date(Number(ts.seconds) * MS_PER_SEC + ts.nanos / NS_PER_MS).toISOString();
}

function view(i: {
  id: string;
  kind: string;
  display: string;
  address: string;
  isDefaultNotify: boolean;
  createdAt?: { seconds: bigint; nanos: number } | undefined;
}): Record<string, unknown> {
  const { id, kind, display, address, isDefaultNotify } = i;
  return { id, kind, display, address, isDefaultNotify, createdAt: toDate(i.createdAt) };
}

function pageSize(raw: string | null): number | undefined {
  if (raw === null) return DEFAULT_PAGE;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return undefined;
  return Math.min(Number(raw), MAX_PAGE);
}

async function listIdentities(ctx: Ctx): Promise<void> {
  const size = pageSize(ctx.q.get('pageSize'));
  const token = ctx.q.get('pageToken') ?? '';
  if (size === undefined) return bad(ctx.res, 'invalid_page_size');
  if (token.length > MAX_TOKEN_LEN) return bad(ctx.res, 'invalid_page_token');
  const page = await ctx.channels.listChannelIdentities({
    userId: ctx.caller.userId,
    pageSize: size,
    pageToken: token,
  });
  const identities = page.identities.map(view);
  sendJson(ctx.res, HTTP_OK, { identities, nextPageToken: page.nextPageToken });
}

async function previewLink(ctx: Ctx): Promise<void> {
  const raw = await body(ctx);
  if (raw === null) return;
  const parsed = codeBody.safeParse(raw);
  if (!parsed.success) return bad(ctx.res, 'invalid_code');
  const r = await ctx.channels.previewLinkCode({ code: parsed.data.code });
  sendJson(ctx.res, HTTP_OK, { kind: r.kind, display: r.display, address: r.address });
}

async function confirmLink(ctx: Ctx): Promise<void> {
  if (!hasFreshStepUp(ctx.caller, Math.floor(Date.now() / MS_PER_SEC))) {
    return sendError(ctx.res, HTTP_UNAUTHORIZED, 'step_up_required', 'step-up required');
  }
  const raw = await body(ctx);
  if (raw === null) return;
  const parsed = codeBody.safeParse(raw);
  if (!parsed.success) return bad(ctx.res, 'invalid_code');
  const r = await ctx.channels.confirmLinkCode({
    userId: ctx.caller.userId,
    code: parsed.data.code,
  });
  const identity = r.identity === undefined ? null : view(r.identity);
  sendJson(ctx.res, HTTP_OK, { identity });
}

async function unlinkIdentity(ctx: Ctx, id: string): Promise<void> {
  if (!ULID.test(id)) return bad(ctx.res, 'invalid_id');
  await ctx.channels.unlinkChannelIdentity({ userId: ctx.caller.userId, identityId: id });
  sendJson(ctx.res, HTTP_OK, { ok: true });
}

async function setDefault(ctx: Ctx, id: string): Promise<void> {
  if (!ULID.test(id)) return bad(ctx.res, 'invalid_id');
  await ctx.channels.setDefaultNotificationIdentity({
    userId: ctx.caller.userId,
    identityId: id,
  });
  sendJson(ctx.res, HTTP_OK, { ok: true });
}

function prefsView(p?: {
  quietStartMin?: number | undefined;
  quietEndMin?: number | undefined;
  timezone: string;
  batchWindowSecs: number;
}): Record<string, unknown> {
  return {
    quietStartMin: p?.quietStartMin ?? null,
    quietEndMin: p?.quietEndMin ?? null,
    timezone: p?.timezone ?? 'UTC',
    batchWindowSecs: p?.batchWindowSecs ?? DEFAULT_BATCH_SECS,
  };
}

async function getPrefs(ctx: Ctx, agentId: string): Promise<void> {
  if (!ULID.test(agentId)) return bad(ctx.res, 'invalid_id');
  const r = await ctx.channels.getAgentNotificationPrefs({
    userId: ctx.caller.userId,
    agentId,
  });
  sendJson(ctx.res, HTTP_OK, prefsView(r.prefs));
}

async function putPrefs(ctx: Ctx, agentId: string): Promise<void> {
  if (!ULID.test(agentId)) return bad(ctx.res, 'invalid_id');
  const raw = await body(ctx);
  if (raw === null) return;
  const parsed = safeParseZod3Refined(prefsBody, quietTogether, raw);
  if (!parsed.success) {
    return bad(ctx.res, 'invalid_prefs', z.flattenError(parsed.error).fieldErrors);
  }
  const { quietStartMin, quietEndMin, timezone, batchWindowSecs } = parsed.data;
  const prefs = {
    quietStartMin: quietStartMin ?? undefined,
    quietEndMin: quietEndMin ?? undefined,
    timezone,
    batchWindowSecs,
  };
  const r = await ctx.channels.setAgentNotificationPrefs({
    userId: ctx.caller.userId,
    agentId,
    prefs,
  });
  sendJson(ctx.res, HTTP_OK, prefsView(r.prefs ?? prefs));
}

/**
 * Handle a channel-link route (the caller has already matched it with {@link isChannelRoute}).
 * @param deps - channel client.
 * @param caller - authenticated caller.
 * @param req - request.
 * @param path - URL pathname.
 * @param res - response.
 */
export async function handleChannel(
  deps: ChannelsDeps,
  caller: ChannelCaller,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const hit = find(req.method, path);
  if (hit === undefined) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
  if (deps.channels === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'channels_unavailable', 'channels unavailable');
  }
  const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
  try {
    await hit[0]({ channels: deps.channels, caller, req, res, q }, hit[1]);
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    fail(res, err);
  }
}
