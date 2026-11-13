import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { SetAgentNotificationsFields } from '@magnet/api-contract';
import type { AgentNotifications } from '@magnet/api-contract';
import type { ChannelLinks } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { z } from 'zod';
import { sendUpstreamError } from './upstream-errors.js';
import { safeParseZod3Refined } from './validation.js';

/** Path of the agent notifications endpoint; capture 1 is the agent id. */
export const AGENT_NOTIFICATIONS_PATH = /^\/v1\/agents\/([^/]+)\/notifications$/;

/** Dependencies of the agent notifications endpoint. */
export interface AgentNotificationsDeps {
  /** Registry ChannelLinks client; absent without REGISTRY_MTLS_URL (route answers 503). */
  channels?: Client<typeof ChannelLinks> | undefined;
}

interface PrefsLike {
  quietStartMin?: number | undefined;
  quietEndMin?: number | undefined;
  timezone: string;
  batchWindowSecs: number;
  version: number;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 4096;
const MAX_INT32 = 2_147_483_647;
const DEFAULT_TIMEZONE = 'UTC';
const DEFAULT_BATCH_SECS = 900;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const HALF_QUIET = 'quiet_start_min and quiet_end_min must be set together';

/** Contract request fields plus this service's int32 cap on the expected version. */
const notificationsBody = SetAgentNotificationsFields.extend({
  expected_version: SetAgentNotificationsFields.shape.expected_version.max(MAX_INT32),
}).strict();

/** Quiet bounds are both set or both null; run with zod 3's refinement rule. */
const halfQuiet = z
  .object({ quiet_start_min: z.unknown().optional(), quiet_end_min: z.unknown().optional() })
  .superRefine((v, ctx) => {
    if ((v.quiet_start_min === null) !== (v.quiet_end_min === null)) {
      ctx.addIssue({ code: 'custom', path: ['quiet_start_min'], message: HALF_QUIET });
    }
  });

/**
 * Serialize registry prefs to the public snake_case JSON shape.
 * @param agentId - the agent the prefs belong to.
 * @param p - registry prefs; absent means defaults (version 0).
 */
export function toNotificationsJson(agentId: string, p?: PrefsLike): AgentNotifications {
  return {
    agent_id: agentId,
    quiet_start_min: p?.quietStartMin ?? null,
    quiet_end_min: p?.quietEndMin ?? null,
    timezone: p?.timezone ?? DEFAULT_TIMEZONE,
    batch_window_secs: p?.batchWindowSecs ?? DEFAULT_BATCH_SECS,
    version: p?.version ?? 0,
  };
}

interface Ctx {
  channels: Client<typeof ChannelLinks>;
  userId: string;
  agentId: string;
  res: ServerResponse;
}

const unavailable = (res: ServerResponse, err?: unknown): void =>
  err === undefined
    ? sendError(res, HTTP_UNAVAILABLE, 'registry_unavailable', 'registry unavailable')
    : sendUpstreamError(res, err, 'registry_unavailable');

async function conflict(c: Ctx, err: ConnectError): Promise<void> {
  try {
    const r = await c.channels.getAgentNotificationPrefs({
      userId: c.userId,
      agentId: c.agentId,
    });
    const notifications = toNotificationsJson(c.agentId, r.prefs);
    sendError(c.res, HTTP_CONFLICT, 'version_conflict', err.rawMessage, { notifications });
  } catch (e) {
    sendUpstreamError(c.res, e, 'registry_unavailable');
  }
}

async function fail(c: Ctx, err: unknown): Promise<void> {
  if (!(err instanceof ConnectError)) return unavailable(c.res, err);
  const { res } = c;
  switch (err.code) {
    case Code.InvalidArgument:
      return sendError(res, HTTP_BAD_REQUEST, 'invalid_argument', err.rawMessage);
    case Code.PermissionDenied:
      return sendError(res, HTTP_FORBIDDEN, 'forbidden', err.rawMessage);
    case Code.NotFound:
      return sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
    case Code.Aborted:
      return conflict(c, err);
    default:
      return unavailable(res, err);
  }
}

function invalidBody(res: ServerResponse, error: z.ZodError): void {
  const fields: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.map(String).join('.') : 'body';
    (fields[key] ??= []).push(issue.message);
  }
  const detail = Object.keys(fields).join(', ');
  sendError(res, HTTP_BAD_REQUEST, 'invalid_argument', `invalid fields: ${detail}`, { fields });
}

async function getNotifications(c: Ctx): Promise<void> {
  const r = await c.channels.getAgentNotificationPrefs({ userId: c.userId, agentId: c.agentId });
  sendJson(c.res, HTTP_OK, toNotificationsJson(c.agentId, r.prefs));
}

async function putNotifications(c: Ctx, req: IncomingMessage): Promise<void> {
  const raw = await readJsonOr413(req, c.res, MAX_BODY_BYTES);
  if (raw === null) return;
  const parsed = safeParseZod3Refined(notificationsBody, halfQuiet, raw);
  if (!parsed.success) return invalidBody(c.res, parsed.error);
  const v = parsed.data;
  const prefs = {
    quietStartMin: v.quiet_start_min ?? undefined,
    quietEndMin: v.quiet_end_min ?? undefined,
    timezone: v.timezone,
    batchWindowSecs: v.batch_window_secs,
    version: 0,
  };
  const r = await c.channels.setAgentNotificationPrefs({
    userId: c.userId,
    agentId: c.agentId,
    prefs,
    expectedVersion: v.expected_version,
  });
  sendJson(c.res, HTTP_OK, toNotificationsJson(c.agentId, r.prefs));
}

/**
 * Handle GET and PUT /v1/agents/:id/notifications.
 * @param deps - registry client.
 * @param userId - authenticated caller.
 * @param agentId - agent id from the path.
 * @param req - request.
 * @param res - response.
 */
export async function handleAgentNotifications(
  deps: AgentNotificationsDeps,
  userId: string,
  agentId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (deps.channels === undefined) return unavailable(res);
  if (!ULID.test(agentId)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
  }
  const c: Ctx = { channels: deps.channels, userId, agentId, res };
  try {
    await (req.method === 'PUT' ? putNotifications(c, req) : getNotifications(c));
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err;
    await fail(c, err);
  }
}
