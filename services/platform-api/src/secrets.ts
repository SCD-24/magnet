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

/** Path of the secret list (GET) and of creating a secret (POST). */
export const SECRETS_PATH = '/v1/secrets';
/** Path of where each secret works, per computer (GET). */
export const SECRETS_WHERE_PATH = '/v1/secrets/where';
/** Path of setting or replacing a secret's value (PUT); capture 1 is the secret id. */
export const SECRET_VALUE_PATH = /^\/v1\/secrets\/([^/]+)\/value$/;
/** Path of reading a secret's non-secret values (GET); capture 1 is the secret id. */
export const SECRET_PUBLIC_VALUES_PATH = /^\/v1\/secrets\/([^/]+)\/public-values$/;
/** Path of one secret (DELETE); capture 1 is the secret id. */
export const SECRET_PATH = /^\/v1\/secrets\/([^/]+)$/;
/** Path of changing a secret's routing (PATCH); capture 1 is the id. */
export const SECRET_ROUTING_PATH = /^\/v1\/secrets\/([^/]+)\/routing$/;
/** Path of deleting a revoked secret's row for good (DELETE); capture 1 is the secret id. */
export const SECRET_RECORD_PATH = /^\/v1\/secrets\/([^/]+)\/record$/;

/** Dependencies of the secret routes. */
export interface SecretsDeps {
  pool: pg.Pool;
  /** Registry Agents client: the agents a secret is attached to must be the caller's. */
  agents: Client<typeof Agents>;
  /** UserSecrets client; absent when MODEL_GATEWAY_URL is unset (writes then answer 503). */
  userSecrets?: Client<typeof UserSecrets> | undefined;
  /** Receives the warning of a failed cleanup after a timed-out secret write. */
  logger?: Logger | undefined;
}

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
/** Longest JSON encoding of one character: a six-byte `\uXXXX` escape. */
const UTF8_MAX_BYTES = 6;
/** Most values of one `headers` secret; matches the api-contract, which does not export it. */
const MAX_VALUES = 4;
/** Room for the JSON braces, the keys and the other fields. */
const ENVELOPE_BYTES = 4096;
/** Bytes of a JSON body holding the most values, each the longest. */
const MAX_BODY_BYTES = MAX_VALUES * SECRET_MAX_VALUE_LENGTH * UTF8_MAX_BYTES + ENVELOPE_BYTES;
const MAX_TASK_ID_LENGTH = 128;
const PG_UNIQUE_VIOLATION = '23505';
const ROUTE_CONFLICT_CONSTRAINT = 'user_secret_route_conflict';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE = 'http://localhost';

/** One request to a secret route. */
interface Ctx {
  deps: SecretsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

/**
 * Whether a request is one of the secret routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isSecretsRoute(method: string | undefined, path: string): boolean {
  if (path === SECRETS_PATH) return method === 'GET' || method === 'POST';
  if (path === SECRETS_WHERE_PATH) return method === 'GET';
  if (SECRET_VALUE_PATH.test(path)) return method === 'PUT';
  if (SECRET_ROUTING_PATH.test(path)) return method === 'PATCH';
  if (SECRET_PUBLIC_VALUES_PATH.test(path)) return method === 'GET';
  return (SECRET_PATH.test(path) || SECRET_RECORD_PATH.test(path)) && method === 'DELETE';
}

/** Answer a failure of a write with its fixed message; anything unexpected is rethrown. */
function answerFailure(res: ServerResponse, err: unknown): void {
  if (err instanceof GatewayFailure) return refuse(res, err.refusal);
  const pgErr = err as { code?: unknown; constraint?: unknown; detail?: unknown } | null;
  if (err instanceof RouteConflict) return refuseRoute(res, err.secret, err.where);
  const raced = pgErr?.constraint === ROUTE_CONFLICT_CONSTRAINT && typeof pgErr.detail === 'string';
  if (raced) return refuseRoute(res, pgErr.detail as string, null);
  if (pgErr?.code === PG_UNIQUE_VIOLATION) return refuse(res, 'conflict');
  throw err;
}

/** 409 naming the secret whose route the write clashes with, and where when it is known. */
function refuseRoute(res: ServerResponse, secret: string, where: string | null): void {
  const at = where === null ? '' : ` on ${where}`;
  const message = `the route conflicts with secret "${secret}"${at}`;
  sendError(res, HTTP_CONFLICT, 'secret_conflict', message);
}

/** The validated body, or undefined after answering 400 (naming the bad fields) / 413. */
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

/** The UserSecrets client, or undefined after answering 503 when it is not configured. */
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

/** The `status` and `taskId` filters of the list, or undefined after answering 400. */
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

/** Longest an agent-ownership lookup may wait on agent-registry before refusing upstream. */
const AGENT_LOOKUP_TIMEOUT_MS = 4_000;

/** Whether every agent id is the caller's; answers 400 naming `agentIds` or 502 when not. */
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

/** Insert the secret as set and store its value with the host's routes; rolls back on a clash. */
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

/** A secret's non-secret values: only a set `headers` secret has any. */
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

/** Change a live secret's routing and send its host's routes; only a set secret routes. */
async function patchRow(
  client: pg.PoolClient,
  grpc: Client<typeof UserSecrets>,
  at: { userId: string; id: string; patch: UpdateSecretRoutingRequest; stepUp: boolean },
): Promise<UserSecretRow | Refusal> {
  const row = await lockLiveSecret(client, at.userId, at.id);
  if (typeof row === 'string') return row;
  // Judged on the row as locked, so a concurrent flip cannot make a stale read skip the step-up.
  if ((turnsAskOff(row, at.patch) || turnsUnattendedOn(row, at.patch)) && !at.stepUp) {
    return 'step_up_required';
  }
  // Nothing is switched on the owner's behalf: both flags at once is refused, not resolved (#198).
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

/** Remove a secret from Vault, then mark it revoked; a revoked row is already gone from Vault. */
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

/** Delete a revoked row; its value left Vault at revoke, so there is no gateway call. */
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

/**
 * Handle the secret routes: `GET /v1/secrets[?status=][&taskId=]`, `GET /v1/secrets/where` (where
 * each set secret works; 502 when unknown), `POST /v1/secrets` (create and store the value; 409 when the name, host or route is taken), `PUT /v1/secrets/:id/value` (fill or
 * replace; 400 when the body does not fit the scheme, 409 when revoked),
 * `GET /v1/secrets/:id/public-values` (the non-secret values of a set `headers` secret; empty when
 * pending or another scheme, 409 when a `headers` secret is revoked), `PATCH /v1/secrets/:id/routing` (409 when revoked or the route clashes; 403 `step_up_required` when it turns `askEachTime` off or `allowUnattended` on without a fresh step-up; 409 `unattended_exclusive` when both would be on),
 * `DELETE /v1/secrets/:id` (revoke, idempotent) and `DELETE /v1/secrets/:id/record` (delete a
 * revoked row; 409 when not revoked, 404 once gone). A value goes to the model gateway and is not
 * stored or logged here; only the gateway's non-secret values are ever returned.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @param stepUp - the caller holds a fresh step-up; turning `askEachTime` off on a secret where it
 *   is on, or `allowUnattended` on where it is off, needs it, else 403 `step_up_required` and nothing
 *   changes (turning `askEachTime` on, or `allowUnattended` off, needs none).
 * @returns the handler promise, or null when no secret route matches.
 */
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
  if (path === SECRETS_WHERE_PATH) {
    return sendWhere(res, () => inUser(c, (cl) => readWhere(cl, userId)), deps.agents, userId);
  }
  const recordId = SECRET_RECORD_PATH.exec(path)?.[1];
  if (recordId !== undefined) return deleteRecord(c, recordId);
  const routingId = SECRET_ROUTING_PATH.exec(path)?.[1];
  if (routingId !== undefined) return patchRouting(c, routingId, stepUp);
  const valueId = SECRET_VALUE_PATH.exec(path)?.[1];
  if (valueId !== undefined) return putValue(c, valueId);
  const publicId = SECRET_PUBLIC_VALUES_PATH.exec(path)?.[1];
  if (publicId !== undefined) return getValues(c, publicId);
  return revokeSecret(c, SECRET_PATH.exec(path)?.[1] ?? '');
}
