import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  BrainEditLessonRequest,
  BrainGroupKind,
  BrainPinLessonRequest,
  BrainSetModeRequest,
  BrainStartOverRequest,
} from '@magnet/api-contract';
import type { BrainMode as BrainModeName, BrainModeSetting } from '@magnet/api-contract';
import { BrainMode } from '@magnet/guard-proto';
import type { Agents, BrainAdmin, ModeSetting } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type { z } from 'zod';
import { KIND_FROM_NAME, inverse, toLessonJson, toStatsJson, toTotalsJson } from './brain-map.js';
import { THRESHOLD_ROUTES } from './brain-thresholds.js';
import { sendUpstreamError } from './upstream-errors.js';

/** Dependencies of the brain routes. */
export interface BrainDeps {
  /** Registry Agents client, used to confirm the caller owns the agent of a per-agent mode. */
  agents: Client<typeof Agents>;
  /** memory-engine BrainAdmin client; absent when MEMORY_ENGINE_URL is unset (routes answer 503). */
  brainAdmin?: Client<typeof BrainAdmin> | undefined;
}

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_UNAVAILABLE = 503;
/** Room for 1000 characters of lesson text in worst-case JSON escaping, plus the other keys. */
const MAX_BODY_BYTES = 16_384;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const DEFAULT_MODE: BrainModeName = 'off'; // brain job default when no setting is stored

const AGENT_ID = 1;
const GROUP_KIND = 1;
const GROUP_NAME = 2;
const GROUP_VERB = 3;
const LESSONS = /^\/v1\/me\/brain\/lessons$/;
const LESSON = /^\/v1\/me\/brain\/lessons\/([^/]+)$/;
const LESSON_PIN = /^\/v1\/me\/brain\/lessons\/([^/]+)\/pin$/;
const GROUP_ACTION = /^\/v1\/me\/brain\/groups\/([^/]+)\/([^/]+)\/(pause|delete)$/;
const ME_MODE = /^\/v1\/me\/brain\/mode$/;
const AGENT_MODE = /^\/v1\/agents\/([^/]+)\/brain\/mode$/;
const START_OVER = /^\/v1\/me\/brain\/start-over$/;
const STATS = /^\/v1\/me\/brain\/stats$/;

interface Ctx {
  admin: Client<typeof BrainAdmin>;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
  m: string[];
  q: URLSearchParams;
}

type Handler = (c: Ctx) => Promise<void>;

interface Route {
  method: string;
  pattern: RegExp;
  handler: Handler;
  agentScoped?: boolean;
}

const MODE_FROM_NAME: Record<BrainModeName, BrainMode> = {
  off: BrainMode.OFF,
  shadow: BrainMode.SHADOW,
  on: BrainMode.ON,
};
const MODE_TO_NAME = inverse(MODE_FROM_NAME);

const invalidBody = (res: ServerResponse, message: string): void => {
  sendError(res, HTTP_BAD_REQUEST, 'invalid_body', message);
};

function fail(res: ServerResponse, err: unknown): void {
  if (!(err instanceof ConnectError)) return sendUpstreamError(res, err, 'brain_unavailable');
  switch (err.code) {
    case Code.InvalidArgument:
      return invalidBody(res, err.rawMessage);
    case Code.NotFound:
      return sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
    case Code.Aborted:
      return sendError(res, HTTP_CONFLICT, 'version_conflict', 'the lesson changed; reload it');
    default:
      return sendUpstreamError(res, err, 'brain_unavailable');
  }
}

async function readBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    return await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (!(err instanceof BodyTooLargeError)) return undefined;
    sendError(res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
    return null;
  }
}

/** Validate a body against a schema; answers 400 / 413 and returns undefined on failure. */
async function parseBody<T>(
  c: Ctx,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): Promise<T | undefined> {
  const raw = await readBody(c.req, c.res);
  if (raw === null) return undefined;
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = parsed.error.issues.flatMap((i) =>
    i.code === 'unrecognized_keys' ? i.keys : i.path.map(String),
  );
  const detail = fields.length > 0 ? [...new Set(fields)].join(', ') : 'body';
  invalidBody(c.res, `invalid fields: ${detail}`);
  return undefined;
}

function captured(c: Ctx, index: number): string | undefined {
  try {
    return decodeURIComponent(c.m[index] ?? '');
  } catch {
    return undefined;
  }
}

const noContent = (c: Ctx): void => {
  c.res.writeHead(HTTP_NO_CONTENT).end();
};

async function listLessons(c: Ctx): Promise<void> {
  const by = BrainGroupKind.safeParse(c.q.get('group_by') ?? 'tool');
  const archived = c.q.get('include_archived') ?? 'false';
  if (!by.success || (archived !== 'true' && archived !== 'false')) {
    return invalidBody(c.res, 'invalid query parameters: group_by, include_archived');
  }
  const out = await c.admin.listLessons({
    userId: c.userId,
    groupBy: KIND_FROM_NAME[by.data],
    includeArchived: archived === 'true',
  });
  sendJson(c.res, HTTP_OK, {
    groups: out.groups.map(toTotalsJson),
    lessons: out.lessons.map(toLessonJson),
  });
}

async function getLesson(c: Ctx): Promise<void> {
  const out = await c.admin.getLesson({ userId: c.userId, lessonId: c.m[1] ?? '' });
  const lesson = out.lesson === undefined ? undefined : toLessonJson(out.lesson);
  sendJson(c.res, HTTP_OK, { lesson, task_ids: out.taskIds });
}

const hasBody = (req: IncomingMessage): boolean =>
  req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] ?? '0') !== '0';

async function pinLesson(c: Ctx): Promise<void> {
  const input = hasBody(c.req) ? await parseBody(c, BrainPinLessonRequest) : { pinned: true };
  if (input === undefined) return;
  const lesson = await c.admin.pinLesson({
    userId: c.userId,
    lessonId: c.m[1] ?? '',
    pinned: input.pinned,
  });
  sendJson(c.res, HTTP_OK, toLessonJson(lesson));
}

async function editLesson(c: Ctx): Promise<void> {
  const input = await parseBody(c, BrainEditLessonRequest);
  if (input === undefined) return;
  const lesson = await c.admin.updateLesson({
    userId: c.userId,
    lessonId: c.m[1] ?? '',
    expectedVersion: input.expected_version,
    userText: input.user_text,
  });
  sendJson(c.res, HTTP_OK, toLessonJson(lesson));
}

const deleteLesson: Handler = async (c) => {
  await c.admin.deleteLesson({ userId: c.userId, lessonId: c.m[1] ?? '' });
  noContent(c);
};

async function groupAction(c: Ctx): Promise<void> {
  const kind = BrainGroupKind.safeParse(c.m[GROUP_KIND]);
  const name = captured(c, GROUP_NAME);
  if (!kind.success || name === undefined) return invalidBody(c.res, 'invalid group');
  const req = { userId: c.userId, kind: KIND_FROM_NAME[kind.data], name };
  const out = await (c.m[GROUP_VERB] === 'pause'
    ? c.admin.pauseGroup(req)
    : c.admin.deleteGroup(req));
  sendJson(c.res, HTTP_OK, { paused: out.paused });
}

/** The mode stored for `agentId` (undefined: the user default), falling back to the default. */
function modeOf(settings: ModeSetting[], agentId: string | undefined): BrainModeName {
  const named = (s: ModeSetting): boolean => s.agentId === agentId;
  const found = settings.find(named) ?? settings.find((s) => s.agentId === undefined);
  return MODE_TO_NAME.get(found?.mode ?? BrainMode.UNSPECIFIED) ?? DEFAULT_MODE;
}

const agentOf = (c: Ctx): string | undefined =>
  AGENT_MODE.test(c.m[0] ?? '') ? c.m[AGENT_ID] : undefined;

async function getMode(c: Ctx): Promise<void> {
  const { settings } = await c.admin.getModes({ userId: c.userId });
  const agentId = agentOf(c);
  const body: BrainModeSetting = { agent_id: agentId ?? null, mode: modeOf(settings, agentId) };
  sendJson(c.res, HTTP_OK, body);
}

async function putMode(c: Ctx): Promise<void> {
  const input = await parseBody(c, BrainSetModeRequest);
  if (input === undefined) return;
  const agentId = agentOf(c);
  await c.admin.setMode({
    userId: c.userId,
    mode: MODE_FROM_NAME[input.mode],
    ...(agentId === undefined ? {} : { agentId }),
  });
  const body: BrainModeSetting = { agent_id: agentId ?? null, mode: input.mode };
  sendJson(c.res, HTTP_OK, body);
}

async function startOver(c: Ctx): Promise<void> {
  const input = await parseBody(c, BrainStartOverRequest);
  if (input === undefined) return;
  await c.admin.startOver({ userId: c.userId, confirmClearDeleted: input.confirm_clear_deleted });
  noContent(c);
}

const stats: Handler = async (c) =>
  sendJson(c.res, HTTP_OK, toStatsJson(await c.admin.stats({ userId: c.userId })));

const ROUTES: readonly Route[] = [
  { method: 'GET', pattern: LESSONS, handler: listLessons },
  { method: 'GET', pattern: LESSON, handler: getLesson },
  { method: 'POST', pattern: LESSON_PIN, handler: pinLesson },
  { method: 'PATCH', pattern: LESSON, handler: editLesson },
  { method: 'DELETE', pattern: LESSON, handler: deleteLesson },
  { method: 'POST', pattern: GROUP_ACTION, handler: groupAction },
  { method: 'GET', pattern: ME_MODE, handler: getMode },
  { method: 'PUT', pattern: ME_MODE, handler: putMode },
  { method: 'GET', pattern: AGENT_MODE, handler: getMode, agentScoped: true },
  { method: 'PUT', pattern: AGENT_MODE, handler: putMode, agentScoped: true },
  { method: 'POST', pattern: START_OVER, handler: startOver },
  { method: 'GET', pattern: STATS, handler: stats },
  ...THRESHOLD_ROUTES,
];

const findRoute = (method: string | undefined, path: string): Route | undefined =>
  ROUTES.find((r) => r.method === method && r.pattern.test(path));

/**
 * Whether a request is one of the brain routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isBrainRoute(method: string | undefined, path: string): boolean {
  return findRoute(method, path) !== undefined;
}

/** Answer 400 / 404 / 502 for a bad or foreign agent id (others' agents are NotFound). */
async function agentAllowed(deps: BrainDeps, c: Ctx): Promise<boolean> {
  const agentId = c.m[AGENT_ID] ?? '';
  if (!ULID.test(agentId)) {
    sendError(c.res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id');
    return false;
  }
  try {
    await deps.agents.getAgent({ userId: c.userId, agentId });
    return true;
  } catch (err) {
    const missing = err instanceof ConnectError && err.code === Code.NotFound;
    if (missing) sendError(c.res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
    else sendUpstreamError(c.res, err, 'registry_unavailable');
    return false;
  }
}

async function handleBrain(deps: BrainDeps, route: Route, c: Ctx): Promise<void> {
  if (route.agentScoped === true && !(await agentAllowed(deps, c))) return;
  try {
    await route.handler(c);
  } catch (err) {
    fail(c.res, err);
  }
}

/**
 * Route a request to the brain handlers: review, pin, edit and delete the lessons the brain
 * learned, pause or delete a tool / program group, read and set the brain mode (user default or
 * one of the caller's agents), start over and read statistics, all through memory-engine and all
 * scoped to the authenticated caller. 400 for bad paths, queries or bodies, 404 for an unknown
 * lesson or an agent the caller does not own, 409 `version_conflict` for a stale
 * `expected_version`, and 503 `brain_unavailable` when memory-engine is not configured or not
 * reachable. Lesson and group deletes and start-over answer 204; group pause and delete answer
 * 200 with `{paused}`.
 * @param deps - registry agents client and BrainAdmin client.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not a brain route.
 */
export function dispatchBrain(
  deps: BrainDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  const route = findRoute(req.method, path);
  if (route === undefined) return null;
  const { brainAdmin: admin } = deps;
  if (admin === undefined) {
    sendError(res, HTTP_UNAVAILABLE, 'brain_unavailable', 'brain unavailable');
    return Promise.resolve();
  }
  const m = route.pattern.exec(path) ?? [];
  const q = new URL(req.url ?? path, 'http://localhost').searchParams;
  return handleBrain(deps, route, { admin, userId, req, res, m, q });
}
