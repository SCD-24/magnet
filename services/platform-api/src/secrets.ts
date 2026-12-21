import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import {
  CreateSecretRequest,
  SECRET_MAX_VALUE_LENGTH,
  SecretStatus,
  SetSecretValueRequest,
  UpdateSecretRoutingRequest,
} from '@magnet/api-contract/secrets';
import type { Agents, UserSecrets } from '@magnet/guard-proto';
import { deleteRevokedSecret, getUserSecret, listUserSecrets, withUserContext } from '@magnet/db';
import type { UserSecretRow } from '@magnet/db';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import type { z } from 'zod';
import {
  GatewayFailure,
  deleteSecret,
  publicValues,
  putHostRoutes,
  refuse,
} from './secrets-gateway.js';
import type { Refusal } from './secrets-gateway.js';
import { holdsBoth, turnsAskOff, turnsUnattendedOn } from './secrets-patch-rules.js';
import { putSecretOrClean, replaceValue } from './secrets-value.js';
import {
  parseActivityQuery,
  readActivity,
  refuseActivityQuery,
  sendActivity,
} from './secrets-activity.js';
import { readWhere, sendWhere } from './secrets-where.js';
import {
  canonicalPrefixes,
  changeRouting,
  findRouteClash,
  hostWrite,
  insertSetSecret,
  lockLiveSecret,
  listedSummaries,
  lockUserSecret,
  markRevoked,
  RouteConflict,
  toSummary,
} from './secrets-store.js';

export const SECRETS_PATH = '/v1/secrets';
export const SECRETS_WHERE_PATH = '/v1/secrets/where';
export const SECRET_VALUE_PATH = /^\/v1\/secrets\/([^/]+)\/value$/;
export const SECRET_PUBLIC_VALUES_PATH = /^\/v1\/secrets\/([^/]+)\/public-values$/;
export const SECRET_PATH = /^\/v1\/secrets\/([^/]+)$/;
export const SECRET_ROUTING_PATH = /^\/v1\/secrets\/([^/]+)\/routing$/;
export const SECRET_RECORD_PATH = /^\/v1\/secrets\/([^/]+)\/record$/;
export const SECRET_ACTIVITY_PATH = /^\/v1\/secrets\/([^/]+)\/unattended-activity$/;

export interface SecretsDeps {
  pool: pg.Pool;
  agents: Client<typeof Agents>;
  userSecrets?: Client<typeof UserSecrets> | undefined;
  logger?: Logger | undefined;
}

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const UTF8_MAX_BYTES = 6;
const MAX_VALUES = 4;
const ENVELOPE_BYTES = 4096;
const MAX_BODY_BYTES = MAX_VALUES * SECRET_MAX_VALUE_LENGTH * UTF8_MAX_BYTES + ENVELOPE_BYTES;
const MAX_TASK_ID_LENGTH = 128;
const PG_UNIQUE_VIOLATION = '23505';
const ROUTE_CONFLICT_CONSTRAINT = 'user_secret_route_conflict';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE = 'http://localhost';

interface Ctx {
  deps: SecretsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

export function isSecretsRoute(method: string | undefined, path: string): boolean {
  if (path === SECRETS_PATH) return method === 'GET' || method === 'POST';
  if (path === SECRETS_WHERE_PATH) return method === 'GET';
  if (SECRET_VALUE_PATH.test(path)) return method === 'PUT';
  if (SECRET_ROUTING_PATH.test(path)) return method === 'PATCH';
  if (SECRET_PUBLIC_VALUES_PATH.test(path) || SECRET_ACTIVITY_PATH.test(path)) {
    return method === 'GET';
  }
  return (SECRET_PATH.test(path) || SECRET_RECORD_PATH.test(path)) && method === 'DELETE';
}

function answerFailure(res: ServerResponse, err: unknown): void {
  if (err instanceof GatewayFailure) return refuse(res, err.refusal);
  const pgErr = err as { code?: unknown; constraint?: unknown; detail?: unknown } | null;
  if (err instanceof RouteConflict) return refuseRoute(res, err.secret, err.where);
  const raced = pgErr?.constraint === ROUTE_CONFLICT_CONSTRAINT && typeof pgErr.detail === 'string';
  if (raced) return refuseRoute(res, pgErr.detail as string, null);
  if (pgErr?.code === PG_UNIQUE_VIOLATION) return refuse(res, 'conflict');
  throw err;
}

function refuseRoute(res: ServerResponse, secret: string, where: string | null): void {
  const at = where === null ? '' : ` on ${where}`;
  const message = `the route conflicts with secret "${secret}"${at}`;
  sendError(res, HTTP_CONFLICT, 'secret_conflict', message);
}

async function parseBody<T>(c: Ctx, schema: z.ZodType<T>): Promise<T | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonBody(c.req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendError(c.res, HTTP_TOO_LARGE, 'body_too_large', 'request body too large');
      return undefined;
    }
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.flatMap((i) => i.path.map(String)))];
  const detail = fields.length > 0 ? fields.join(', ') : 'body';
  sendError(c.res, HTTP_BAD_REQUEST, 'invalid_body', `invalid fields: ${detail}`);
  return undefined;
}

function gateway(c: Ctx): Client<typeof UserSecrets> | undefined {
  if (c.deps.userSecrets === undefined) refuse(c.res, 'not_configured');
  return c.deps.userSecrets;
}

function inUser<T>(c: Ctx, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return withUserContext(c.deps.pool, c.userId, async (client) => {
    await client.query('SET LOCAL ROLE platform_api_secrets');
    return fn(client);
  });
}

function listFilters(c: Ctx): [SecretStatus | undefined, string | undefined] | undefined {
  const q = new URL(c.req.url ?? '/', BASE).searchParams;
  const rawStatus = q.get('status');
  const taskId = q.get('taskId') ?? undefined;
  const status = rawStatus === null ? undefined : SecretStatus.safeParse(rawStatus);
  const badTask = taskId !== undefined && (taskId === '' || taskId.length > MAX_TASK_ID_LENGTH);
  if (status?.success === false || badTask) {
    sendError(c.res, HTTP_BAD_REQUEST, 'invalid_query', 'invalid query: status, taskId');
    return undefined;
  }
  return [status?.data, taskId];
}

async function listSecrets(c: Ctx): Promise<void> {
  const filters = listFilters(c);
  if (filters === undefined) return;
  const rows = await inUser(c, (client) => listUserSecrets(client, c.userId, filters[0]));
  sendJson(c.res, HTTP_OK, await listedSummaries(c.deps.pool, c.userId, rows, filters));
}

const AGENT_LOOKUP_TIMEOUT_MS = 4_000;

async function ownsAgents(c: Ctx, agentIds: string[]): Promise<boolean> {
  try {
    const opts = { timeoutMs: AGENT_LOOKUP_TIMEOUT_MS };
    for (const agentId of agentIds)
      await c.deps.agents.getAgent({ userId: c.userId, agentId }, opts);
    return true;
  } catch (err) {
    if (!(err instanceof ConnectError) || err.code !== Code.NotFound) refuse(c.res, 'upstream');
    else sendError(c.res, HTTP_BAD_REQUEST, 'invalid_body', 'invalid fields: agentIds');
    return false;
  }
}

async function createRow(
  client: pg.PoolClient,
  grpc: Client<typeof UserSecrets>,
  c: Ctx,
  body: CreateSecretRequest,
): Promise<UserSecretRow> {
  const clash = await findRouteClash(client, c.userId, body);
  if (clash !== null) throw new RouteConflict(clash.name, clash.where);
  const made = await insertSetSecret(client, c.userId, body);
  await putSecretOrClean(grpc, client, { row: made, given: body, fresh: true }, c.deps.logger);
  return made;
}

async function createSecret(c: Ctx): Promise<void> {
  const grpc = gateway(c);
  const parsed = grpc === undefined ? undefined : await parseBody(c, CreateSecretRequest);
  if (grpc === undefined || parsed === undefined) return;
  if (!(await ownsAgents(c, parsed.agentIds))) return;
  const body = { ...parsed, pathPrefixes: canonicalPrefixes(parsed.pathPrefixes, parsed.host) };
  try {
    const row = await inUser(c, (client) => createRow(client, grpc, c, body));
    sendJson(c.res, HTTP_CREATED, toSummary(row));
  } catch (err) {
    answerFailure(c.res, err);
  }
}

async function putValue(c: Ctx, id: string): Promise<void> {
  const grpc = gateway(c);
  if (grpc === undefined) return;
  if (!UUID.test(id)) return refuse(c.res, 'unknown');
  const body = await parseBody(c, SetSecretValueRequest);
  if (body === undefined) return;
  const at = { userId: c.userId, id, body };
  try {
    const done = await inUser(c, (client) => replaceValue(client, grpc, at, c.deps.logger));
    if (typeof done === 'string') return refuse(c.res, done);
    sendJson(c.res, HTTP_OK, toSummary(done));
  } catch (err) {
    answerFailure(c.res, err);
  }
}

async function valuesOf(c: Ctx, grpc: Client<typeof UserSecrets>, id: string) {
  const row = await inUser(c, (client) => getUserSecret(client, c.userId, id));
  if (row === null) return 'unknown';
  if (row.scheme !== 'headers' || row.status === 'pending') return [];
  return row.status === 'revoked' ? 'revoked' : publicValues(grpc, row);
}

async function getValues(c: Ctx, id: string): Promise<void> {
  const grpc = gateway(c);
  if (grpc === undefined) return;
  if (!UUID.test(id)) return refuse(c.res, 'unknown');
  try {
    const values = await valuesOf(c, grpc, id);
    if (typeof values === 'string') return refuse(c.res, values);
    sendJson(c.res, HTTP_OK, { values });
  } catch (err) {
    answerFailure(c.res, err);
  }
}

async function getActivity(c: Ctx, id: string): Promise<void> {
  if (!UUID.test(id)) return refuse(c.res, 'unknown');
  const query = parseActivityQuery(new URL(c.req.url ?? '/', BASE).searchParams);
  if (query === undefined) return refuseActivityQuery(c.res);
  const read = async (client: pg.PoolClient) => {
    const row = await getUserSecret(client, c.userId, id);
    return row === null ? null : readActivity(client, row, query);
  };
  const page = await inUser(c, read);
  if (page === null) return refuse(c.res, 'unknown');
  sendActivity(c.res, page);
}

async function patchRow(
  client: pg.PoolClient,
  grpc: Client<typeof UserSecrets>,
  at: { userId: string; id: string; patch: UpdateSecretRoutingRequest; stepUp: boolean },
): Promise<UserSecretRow | Refusal> {
  const row = await lockLiveSecret(client, at.userId, at.id);
  if (typeof row === 'string') return row;
  if ((turnsAskOff(row, at.patch) || turnsUnattendedOn(row, at.patch)) && !at.stepUp) {
    return 'step_up_required';
  }
  if (holdsBoth(row, at.patch)) return 'unattended_exclusive';
  const done = await changeRouting(client, row, at.patch);
  if (done.status !== 'set') return done;
  const write = await hostWrite(client, done, true);
  await putHostRoutes(grpc, { userId: at.userId, host: done.host }, write);
  return done;
}

async function patchRouting(c: Ctx, id: string, stepUp: boolean): Promise<void> {
  const grpc = gateway(c);
  if (grpc !== undefined && !UUID.test(id)) return refuse(c.res, 'unknown');
  const patch = grpc === undefined ? undefined : await parseBody(c, UpdateSecretRoutingRequest);
  if (grpc === undefined || patch === undefined || !(await ownsAgents(c, patch.agentIds ?? [])))
    return;
  try {
    const run = (client: pg.PoolClient) =>
      patchRow(client, grpc, { userId: c.userId, id, patch, stepUp });
    const done = await inUser(c, run);
    if (typeof done === 'string') return refuse(c.res, done);
    sendJson(c.res, HTTP_OK, toSummary(done));
  } catch (err) {
    answerFailure(c.res, err);
  }
}

async function revokeRow(
  client: pg.PoolClient,
  grpc: Client<typeof UserSecrets>,
  userId: string,
  id: string,
): Promise<Refusal | undefined> {
  const row = await lockUserSecret(client, userId, id);
  if (row === null) return 'unknown';
  if (row.status !== 'revoked') {
    const write = await hostWrite(client, row, false);
    await deleteSecret(grpc, { userId, name: row.name }, write);
    await markRevoked(client, row);
  }
  return undefined;
}

async function revokeSecret(c: Ctx, id: string): Promise<void> {
  const grpc = gateway(c);
  if (grpc === undefined) return;
  if (!UUID.test(id)) return refuse(c.res, 'unknown');
  try {
    const refused = await inUser(c, (client) => revokeRow(client, grpc, c.userId, id));
    if (refused !== undefined) return refuse(c.res, refused);
    c.res.writeHead(HTTP_NO_CONTENT).end();
  } catch (err) {
    answerFailure(c.res, err);
  }
}

async function deleteRow(
  client: pg.PoolClient,
  userId: string,
  id: string,
): Promise<Refusal | undefined> {
  const row = await lockUserSecret(client, userId, id);
  if (row === null) return 'unknown';
  if (row.status !== 'revoked') return 'not_revoked';
  return (await deleteRevokedSecret(client, id)) ? undefined : 'unknown';
}

async function deleteRecord(c: Ctx, id: string): Promise<void> {
  if (!UUID.test(id)) return refuse(c.res, 'unknown');
  const refused = await inUser(c, (client) => deleteRow(client, c.userId, id));
  if (refused !== undefined) return refuse(c.res, refused);
  c.res.writeHead(HTTP_NO_CONTENT).end();
}

function dispatchReads(c: Ctx, path: string): Promise<void> | null {
  const activityId = SECRET_ACTIVITY_PATH.exec(path)?.[1];
  if (activityId !== undefined) return getActivity(c, activityId);
  const publicId = SECRET_PUBLIC_VALUES_PATH.exec(path)?.[1];
  return publicId === undefined ? null : getValues(c, publicId);
}

function getWhere(c: Ctx): Promise<void> {
  const read = () => inUser(c, (cl) => readWhere(cl, c.userId));
  return sendWhere(c.res, read, c.deps.agents, c.userId);
}

export function dispatchSecrets(
  deps: SecretsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
  stepUp = false,
): Promise<void> | null {
  if (!isSecretsRoute(req.method, path)) return null;
  const c = { deps, userId, req, res };
  if (path === SECRETS_PATH) return req.method === 'GET' ? listSecrets(c) : createSecret(c);
  if (path === SECRETS_WHERE_PATH) return getWhere(c);
  const recordId = SECRET_RECORD_PATH.exec(path)?.[1];
  if (recordId !== undefined) return deleteRecord(c, recordId);
  const routingId = SECRET_ROUTING_PATH.exec(path)?.[1];
  if (routingId !== undefined) return patchRouting(c, routingId, stepUp);
  const valueId = SECRET_VALUE_PATH.exec(path)?.[1];
  if (valueId !== undefined) return putValue(c, valueId);
  const readOnly = dispatchReads(c, path);
  if (readOnly !== null) return readOnly;
  return revokeSecret(c, SECRET_PATH.exec(path)?.[1] ?? '');
}
