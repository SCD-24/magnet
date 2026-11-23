import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import type { PolicyGuard } from '@magnet/guard-proto';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import { BUNDLE_TEMPLATES } from './gate-templates.js';
import { listOutbound, type GateOutboundDeps } from './gate-outbound.js';
import { dispatchPrApproval, isPrApprovalRoute } from './pr-approval.js';

/** Dependencies of the gate settings routes. */
export interface GateSettingsDeps extends GateOutboundDeps {
  pool: pg.Pool;
  /** Policy Guard client; absent in dev, the routes then answer 502. */
  guard?: Client<typeof PolicyGuard> | undefined;
}

type Guard = Client<typeof PolicyGuard>;

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_BAD_GATEWAY = 502;
/** Room for the largest bundle: 200 hosts of 253 characters. */
const MAX_BODY_BYTES = 65_536;
const MAX_HOST_CHARS = 253;
const MAX_BUNDLE_HOSTS = 200;
const MAX_NAME_CHARS = 200;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODES = new Set(['off', 'shadow', 'enforce']);
const FINISHED = new Set(['done', 'failed', 'cancelled']);
const STATUS_PATH = /^\/v1\/gate\/status$/;
const OUTBOUND_PATH = /^\/v1\/gate\/outbound$/;
const SKIP_ALL_PATH = /^\/v1\/gate\/skip-all$/;
const ALLOWLIST_PATH = /^\/v1\/gate\/allowlist$/;
const BUNDLES_PATH = /^\/v1\/gate\/bundles$/;
const RUN_GRANTS_PATH = /^\/v1\/gate\/run-grants$/;
const OVERRIDE_PATH = /^\/v1\/gate\/agents\/([^/]+)\/override$/;
const AGENT_SKIP_ALL_PATH = /^\/v1\/gate\/agents\/([^/]+)\/skip-all$/;
const ALLOW_ITEM_PATH = /^\/v1\/gate\/allowlist\/([^/]+)$/;
const BUNDLE_TEMPLATE_PATH = /^\/v1\/gate\/bundles\/from-template$/;
const BUNDLE_PATH = /^\/v1\/gate\/bundles\/([^/]+)$/;
const BUNDLE_ALLOWED_PATH = /^\/v1\/gate\/bundles\/([^/]+)\/allowed$/;
const TASK_RUN_PATH = /^\/v1\/gate\/tasks\/([^/]+)\/run$/;
const TASK_RUN_SQL = 'SELECT run_id, owner_agent_id, status FROM runtime.task WHERE id = $1';

const host = z.string().min(1).max(MAX_HOST_CHARS);
const enabledBody = z.object({ enabled: z.boolean() });
const allowedBody = z.object({ allowed: z.boolean() });
const allowBody = z.object({ host, agentId: z.string().regex(ULID).optional() });
const bundleBody = z.object({
  name: z.string().min(1).max(MAX_NAME_CHARS),
  hosts: z.array(host).min(1).max(MAX_BUNDLE_HOSTS),
});
const templateBody = z.object({ template: z.string().min(1).max(MAX_NAME_CHARS) });
const grantsBody = z.object({
  taskId: z.string().regex(ULID),
  hosts: z.array(host).min(1).max(MAX_BUNDLE_HOSTS),
});

interface TaskRunRow {
  run_id: string | null;
  owner_agent_id: string;
  status: string;
}

/** One authenticated call to a gate route. */
interface Call {
  guard: Guard;
  userOidcToken: string;
  req: IncomingMessage;
  res: ServerResponse;
}

function say(res: ServerResponse, status: number, code: string): void {
  sendError(res, status, code, code.replace(/_/g, ' '));
}

/** The guard's reason is a fixed machine code, so it is safe to hand on as ours. */
export function failure(err: unknown): [number, string] {
  if (!(err instanceof ConnectError)) return [HTTP_BAD_GATEWAY, 'guard_unavailable'];
  const reason = err.rawMessage;
  if (err.code === Code.Unauthenticated) return [HTTP_UNAUTHORIZED, 'unauthorized'];
  if (err.code === Code.PermissionDenied) return [HTTP_FORBIDDEN, 'forbidden'];
  if (err.code === Code.NotFound) return [HTTP_NOT_FOUND, reason];
  if (err.code === Code.InvalidArgument) return [HTTP_BAD_REQUEST, reason];
  if (err.code === Code.AlreadyExists) return [HTTP_CONFLICT, reason];
  if (err.code !== Code.FailedPrecondition) return [HTTP_BAD_GATEWAY, 'guard_unavailable'];
  return reason === 'step_up_required' ? [HTTP_FORBIDDEN, reason] : [HTTP_CONFLICT, reason];
}

/** Answers the guard's result as JSON, or its failure. */
async function relay(res: ServerResponse, call: () => Promise<object>): Promise<void> {
  try {
    sendJson(res, HTTP_OK, await call());
  } catch (err) {
    const [status, code] = failure(err);
    say(res, status, code);
  }
}

/** [relay] for a call whose success has nothing to say. */
async function relayEmpty(res: ServerResponse, call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
    res.writeHead(HTTP_NO_CONTENT).end();
  } catch (err) {
    const [status, code] = failure(err);
    say(res, status, code);
  }
}

/** The body parsed by `schema`; undefined after answering 400 or 413. */
async function bodyOf<T>(c: Call, schema: z.ZodType<T>): Promise<T | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonBody(c.req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      say(c.res, HTTP_TOO_LARGE, 'body_too_large');
      return undefined;
    }
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  say(c.res, HTTP_BAD_REQUEST, 'invalid_body');
  return undefined;
}

/** The path's id when it fits `format`; undefined after answering 400. */
function idOf(c: Call, match: RegExpExecArray, format: RegExp): string | undefined {
  const id = match[1] ?? '';
  if (format.test(id)) return id;
  say(c.res, HTTP_BAD_REQUEST, 'invalid_id');
  return undefined;
}

function getStatus({ guard, userOidcToken, res }: Call): Promise<void> {
  return relay(res, async () => {
    const r = await guard.getGateSwitches({ userOidcToken });
    return {
      mode: MODES.has(r.gateMode) ? r.gateMode : 'off',
      skipAll: r.skipAll,
      overrideAgentIds: r.overrideAgentIds,
      skipAllAgentIds: r.skipAllAgentIds,
    };
  });
}

async function putSkipAll(c: Call): Promise<void> {
  const body = await bodyOf(c, enabledBody);
  if (body === undefined) return;
  const { guard, userOidcToken } = c;
  return relay(c.res, async () => {
    const { enabled } = await guard.setSkipAll({ userOidcToken, enabled: body.enabled });
    return { enabled };
  });
}

type AgentSwitchReq = { userOidcToken: string; agentId: string; enabled: boolean };

/** Sets one agent's switch through `set`, under the same id, body and error rules for each. */
async function putAgentSwitch(
  c: Call,
  match: RegExpExecArray,
  set: (guard: Guard, req: AgentSwitchReq) => Promise<{ enabled: boolean }>,
): Promise<void> {
  const agentId = idOf(c, match, ULID);
  if (agentId === undefined) return;
  const body = await bodyOf(c, enabledBody);
  if (body === undefined) return;
  const { guard, userOidcToken } = c;
  return relay(c.res, async () => {
    const { enabled } = await set(guard, { userOidcToken, agentId, enabled: body.enabled });
    return { enabled };
  });
}

function putOverride(c: Call, match: RegExpExecArray): Promise<void> {
  return putAgentSwitch(c, match, (guard, req) => guard.setAgentOverride(req));
}

function putAgentSkipAll(c: Call, match: RegExpExecArray): Promise<void> {
  return putAgentSwitch(c, match, (guard, req) => guard.setAgentSkipAll(req));
}

function allowJson(e: { id: string; agentId: string; host: string; source: string }): object {
  const { id, host: name, source } = e;
  return { id, agentId: e.agentId === '' ? null : e.agentId, host: name, source };
}

function bundleJson(b: { id: string; name: string; hosts: string[]; allowed: boolean }): object {
  return { id: b.id, name: b.name, hosts: b.hosts, allowed: b.allowed };
}

function getAllowlist({ guard, userOidcToken, res }: Call): Promise<void> {
  return relay(res, async () => {
    const { entries } = await guard.listDestinationAllow({ userOidcToken });
    return { entries: entries.map(allowJson) };
  });
}

async function postAllow(c: Call): Promise<void> {
  const body = await bodyOf(c, allowBody);
  if (body === undefined) return;
  const { guard, userOidcToken } = c;
  const req = { userOidcToken, agentId: body.agentId ?? '', host: body.host };
  return relay(c.res, async () => allowJson(await guard.addDestinationAllow(req)));
}

function deleteAllow(c: Call, match: RegExpExecArray): Promise<void> | void {
  const id = idOf(c, match, UUID);
  if (id === undefined) return;
  const { guard, userOidcToken } = c;
  return relayEmpty(c.res, () => guard.removeDestinationAllow({ userOidcToken, id }));
}

function getBundles({ guard, userOidcToken, res }: Call): Promise<void> {
  return relay(res, async () => {
    const { bundles } = await guard.listDestinationBundles({ userOidcToken });
    return { bundles: bundles.map(bundleJson) };
  });
}

async function postBundle(c: Call): Promise<void> {
  const body = await bodyOf(c, bundleBody);
  if (body === undefined) return;
  const { guard, userOidcToken } = c;
  const req = { userOidcToken, ...body };
  return relay(c.res, async () => bundleJson(await guard.addDestinationBundle(req)));
}

/** Adds the template's bundle for the caller, off; a bundle of that name already there is returned. */
async function postBundleFromTemplate(c: Call): Promise<void> {
  const body = await bodyOf(c, templateBody);
  if (body === undefined) return;
  const hosts = BUNDLE_TEMPLATES.get(body.template);
  if (hosts === undefined) return say(c.res, HTTP_BAD_REQUEST, 'unknown_template');
  const { guard, userOidcToken } = c;
  return relay(c.res, async () => {
    const { bundles } = await guard.listDestinationBundles({ userOidcToken });
    const existing = bundles.find((b) => b.name === body.template);
    if (existing !== undefined) return bundleJson(existing);
    const req = { userOidcToken, name: body.template, hosts: [...hosts] };
    return bundleJson(await guard.addDestinationBundle(req));
  });
}

async function putBundle(c: Call, match: RegExpExecArray): Promise<void> {
  const id = idOf(c, match, UUID);
  if (id === undefined) return;
  const body = await bodyOf(c, bundleBody);
  if (body === undefined) return;
  const { guard, userOidcToken } = c;
  const req = { userOidcToken, id, ...body };
  return relay(c.res, async () => bundleJson(await guard.editDestinationBundle(req)));
}

function deleteBundle(c: Call, match: RegExpExecArray): Promise<void> | void {
  const id = idOf(c, match, UUID);
  if (id === undefined) return;
  const { guard, userOidcToken } = c;
  return relayEmpty(c.res, () => guard.removeDestinationBundle({ userOidcToken, id }));
}

async function putBundleAllowed(c: Call, match: RegExpExecArray): Promise<void> {
  const id = idOf(c, match, UUID);
  if (id === undefined) return;
  const body = await bodyOf(c, allowedBody);
  if (body === undefined) return;
  const { guard, userOidcToken } = c;
  const req = { userOidcToken, id, allowed: body.allowed };
  return relay(c.res, async () => bundleJson(await guard.setDestinationBundleAllowed(req)));
}

async function postGrants(c: Call): Promise<void> {
  const body = await bodyOf(c, grantsBody);
  if (body === undefined) return;
  const { guard, userOidcToken } = c;
  return relay(c.res, async () => {
    const r = await guard.grantRunDestinations({ userOidcToken, ...body });
    return { agentId: r.agentId, runId: r.runId, hosts: r.hosts };
  });
}

/** The run of a task, read under the caller's row-level security; it needs no guard. */
async function getTaskRun(
  deps: GateSettingsDeps,
  userId: string,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const id = TASK_RUN_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(id)) return say(res, HTTP_BAD_REQUEST, 'invalid_id');
  const { rows } = await withUserContext(deps.pool, userId, (client) =>
    client.query<TaskRunRow>(TASK_RUN_SQL, [id]),
  );
  const row = rows[0];
  if (row === undefined) return say(res, HTTP_NOT_FOUND, 'not_found');
  const { run_id: runId, owner_agent_id: agentId, status } = row;
  sendJson(res, HTTP_OK, { runId, agentId, open: !FINISHED.has(status) });
}

type Handler = (c: Call, match: RegExpExecArray) => Promise<void> | void;
type Route = { method: string; path: RegExp; handle: Handler };

const ROUTES: Route[] = [
  { method: 'GET', path: STATUS_PATH, handle: getStatus },
  { method: 'PUT', path: SKIP_ALL_PATH, handle: putSkipAll },
  { method: 'PUT', path: OVERRIDE_PATH, handle: putOverride },
  { method: 'PUT', path: AGENT_SKIP_ALL_PATH, handle: putAgentSkipAll },
  { method: 'GET', path: ALLOWLIST_PATH, handle: getAllowlist },
  { method: 'POST', path: ALLOWLIST_PATH, handle: postAllow },
  { method: 'DELETE', path: ALLOW_ITEM_PATH, handle: deleteAllow },
  { method: 'GET', path: BUNDLES_PATH, handle: getBundles },
  { method: 'POST', path: BUNDLES_PATH, handle: postBundle },
  { method: 'POST', path: BUNDLE_TEMPLATE_PATH, handle: postBundleFromTemplate },
  { method: 'PUT', path: BUNDLE_PATH, handle: putBundle },
  { method: 'DELETE', path: BUNDLE_PATH, handle: deleteBundle },
  { method: 'PUT', path: BUNDLE_ALLOWED_PATH, handle: putBundleAllowed },
  { method: 'POST', path: RUN_GRANTS_PATH, handle: postGrants },
];

function find(method: string | undefined, path: string) {
  for (const route of ROUTES) {
    const match = route.method === method ? route.path.exec(path) : null;
    if (match !== null) return { route, match };
  }
  return undefined;
}

const isOutbound = (method: string | undefined, path: string): boolean =>
  method === 'GET' && OUTBOUND_PATH.test(path);
const isTaskRun = (method: string | undefined, path: string): boolean =>
  method === 'GET' && TASK_RUN_PATH.test(path);

/**
 * Whether a request is one of the gate settings routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isGateRoute(method: string | undefined, path: string): boolean {
  return (
    isOutbound(method, path) ||
    isTaskRun(method, path) ||
    isPrApprovalRoute(method, path) ||
    find(method, path) !== undefined
  );
}

/**
 * Route `/v1/gate/*`: the Guard's gate mode and switches, the allowlist and bundles, and the
 * pre-flight's run grants. Each is relayed with the caller's bearer token, which the Guard validates
 * itself; `/outbound` and a task's run are the caller's own reads. Errors keep the Guard's reason:
 * 400, 401, 403 (`step_up_required`), 404, 409, and 502 `guard_unavailable`.
 * @param deps - guard, registry clients and pool.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not a gate route.
 */
export function dispatchGate(
  deps: GateSettingsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (isPrApprovalRoute(req.method, path)) return dispatchPrApproval(deps, req, path, res);
  if (isOutbound(req.method, path)) return listOutbound(deps, userId, res);
  if (isTaskRun(req.method, path)) return getTaskRun(deps, userId, path, res);
  const found = find(req.method, path);
  if (found === undefined) return null;
  const { guard } = deps;
  if (guard === undefined) {
    say(res, HTTP_BAD_GATEWAY, 'guard_unavailable');
    return Promise.resolve();
  }
  const userOidcToken = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const c = { guard, userOidcToken, req, res };
  return Promise.resolve(found.route.handle(c, found.match));
}
