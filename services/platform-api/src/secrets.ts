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
import type { Agents, HostRoute, UserSecrets } from '@magnet/guard-proto';
import { deleteRevokedSecret, listUserSecrets, withUserContext } from '@magnet/db';
import type { UserSecretRow } from '@magnet/db';
import { BodyTooLargeError, readJsonBody, sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import type { z } from 'zod';
import {
  canonicalPrefixes,
  changeRouting,
  findRouteClash,
  hostRoutes,
  insertSetSecret,
  listedSummaries,
  lockLiveSecret,
  lockUserSecret,
  markRevoked,
  markValueStored,
  RouteConflict,
  toSummary,
} from './secrets-store.js';

/** Path of the secret list (GET) and of creating a secret (POST). */
export const SECRETS_PATH = '/v1/secrets';
/** Path of setting or replacing a secret's value (PUT); capture 1 is the secret id. */
export const SECRET_VALUE_PATH = /^\/v1\/secrets\/([^/]+)\/value$/;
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
}

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
/** Longest JSON encoding of one character: a six-byte `\uXXXX` escape. */
const UTF8_MAX_BYTES = 6;
/** Room for the JSON braces, the keys and the other fields. */
const ENVELOPE_BYTES = 4096;
/** Bytes of a JSON body holding the longest value. */
const MAX_BODY_BYTES = SECRET_MAX_VALUE_LENGTH * UTF8_MAX_BYTES + ENVELOPE_BYTES;
const MAX_TASK_ID_LENGTH = 128;
const PG_UNIQUE_VIOLATION = '23505';
const ROUTE_CONFLICT_CONSTRAINT = 'user_secret_route_conflict';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE = 'http://localhost';

/** Fixed answers. No message ever carries a gateway or database error text. */
const REFUSALS = {
  conflict: [HTTP_CONFLICT, 'secret_conflict', 'a secret with this name or host exists'],
  revoked: [HTTP_CONFLICT, 'secret_revoked', 'the secret is revoked'],
  not_revoked: [HTTP_CONFLICT, 'secret_not_revoked', 'the secret is not revoked'],
  invalid: [HTTP_BAD_REQUEST, 'invalid_body', 'the secret store refused the secret'],
  unavailable: [HTTP_UNAVAILABLE, 'secrets_unavailable', 'secret store unavailable'],
  upstream: [HTTP_BAD_GATEWAY, 'bad_gateway', 'secret store error'],
  unknown: [HTTP_NOT_FOUND, 'unknown_secret', 'unknown secret'],
  not_configured: [HTTP_UNAVAILABLE, 'unavailable', 'secret store not configured'],
} as const;
type Refusal = keyof typeof REFUSALS;

/** One request to a secret route. */
interface Ctx {
  deps: SecretsDeps;
  userId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

/** A gateway call that failed, reduced to the fixed answer for it: the error text is dropped. */
class GatewayFailure extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal);
  }
}

/**
 * Whether a request is one of the secret routes.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isSecretsRoute(method: string | undefined, path: string): boolean {
  if (path === SECRETS_PATH) return method === 'GET' || method === 'POST';
  if (SECRET_VALUE_PATH.test(path)) return method === 'PUT';
  if (SECRET_ROUTING_PATH.test(path)) return method === 'PATCH';
  return (SECRET_PATH.test(path) || SECRET_RECORD_PATH.test(path)) && method === 'DELETE';
}

function refuse(res: ServerResponse, why: Refusal): void {
  const [status, code, message] = REFUSALS[why];
  sendError(res, status, code, message);
}

/** The fixed answer for a failed gateway call. */
function gatewayRefusal(err: unknown): Refusal {
  const code = err instanceof ConnectError ? err.code : undefined;
  if (code === Code.AlreadyExists) return 'conflict';
  if (code === Code.InvalidArgument) return 'invalid';
  if (code === Code.Unavailable || code === Code.DeadlineExceeded) return 'unavailable';
  return 'upstream';
}

/** Run a gateway call; whatever it throws becomes a {@link GatewayFailure} without the text. */
async function viaGateway(call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
  } catch (err) {
    throw new GatewayFailure(gatewayRefusal(err));
  }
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

/** Store a row's secret in Vault through the gateway with the row's own metadata. */
function putSecret(
  grpc: Client<typeof UserSecrets>,
  row: UserSecretRow,
  value: string,
  routes: HostRoute[],
): Promise<void> {
  const { name, host, scheme } = row;
  const header = row.header ?? '';
  const username = row.username ?? '';
  const meta = { ...{ userId: row.user_id, name, host, scheme }, header, username };
  return viaGateway(() => grpc.putSecret({ ...meta, value, routes }));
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

/** Whether every agent id is the caller's; answers 400 naming `agentIds` or 502 when not. */
async function ownsAgents(c: Ctx, agentIds: string[]): Promise<boolean> {
  try {
    for (const agentId of agentIds) await c.deps.agents.getAgent({ userId: c.userId, agentId });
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
  await putSecret(grpc, made, body.value, await hostRoutes(client, made, true));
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

/** Store the value of a pending or set secret; the row stays as it was when the store fails. */
async function replaceValue(
  client: pg.PoolClient,
  grpc: Client<typeof UserSecrets>,
  at: { userId: string; id: string; value: string },
): Promise<UserSecretRow | Refusal> {
  const row = await lockLiveSecret(client, at.userId, at.id);
  if (typeof row === 'string') return row;
  await putSecret(grpc, row, at.value, await hostRoutes(client, row, true));
  return markValueStored(client, row);
}

async function putValue(c: Ctx, id: string): Promise<void> {
  const grpc = gateway(c);
  if (grpc === undefined) return;
  if (!UUID.test(id)) return refuse(c.res, 'unknown');
  const body = await parseBody(c, SetSecretValueRequest);
  if (body === undefined) return;
  const at = { userId: c.userId, id, value: body.value };
  try {
    const done = await inUser(c, (client) => replaceValue(client, grpc, at));
    if (typeof done === 'string') return refuse(c.res, done);
    sendJson(c.res, HTTP_OK, toSummary(done));
  } catch (err) {
    answerFailure(c.res, err);
  }
}

/** Change a live secret's routing and send its host's routes; only a set secret routes. */
async function patchRow(
  client: pg.PoolClient,
  grpc: Client<typeof UserSecrets>,
  at: { userId: string; id: string; patch: UpdateSecretRoutingRequest },
): Promise<UserSecretRow | Refusal> {
  const row = await lockLiveSecret(client, at.userId, at.id);
  if (typeof row === 'string') return row;
  const done = await changeRouting(client, row, at.patch);
  if (done.status !== 'set') return done;
  const routes = await hostRoutes(client, done, true);
  await viaGateway(() => grpc.putHostRoutes({ userId: at.userId, host: done.host, routes }));
  return done;
}

async function patchRouting(c: Ctx, id: string): Promise<void> {
  const grpc = gateway(c);
  if (grpc !== undefined && !UUID.test(id)) return refuse(c.res, 'unknown');
  const patch = grpc === undefined ? undefined : await parseBody(c, UpdateSecretRoutingRequest);
  if (grpc === undefined || patch === undefined || !(await ownsAgents(c, patch.agentIds ?? [])))
    return;
  try {
    const run = (client: pg.PoolClient) => patchRow(client, grpc, { userId: c.userId, id, patch });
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
    const routes = await hostRoutes(client, row, false);
    await viaGateway(() => grpc.deleteSecret({ userId, name: row.name, routes }));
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
 * Handle the secret routes: `GET /v1/secrets[?status=][&taskId=]`, `POST /v1/secrets` (create and
 * store the value; 409 when the name, host or route is taken), `PUT /v1/secrets/:id/value` (fill or
 * replace; 409 when revoked), `PATCH /v1/secrets/:id/routing` (409 when revoked or the route clashes),
 * `DELETE /v1/secrets/:id` (revoke, idempotent) and `DELETE /v1/secrets/:id/record` (delete a
 * revoked row; 409 when not revoked, 404 once gone). The value goes to the model gateway and
 * nowhere else: it is not stored, logged or returned.
 * @param deps - route dependencies.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when no secret route matches.
 */
export function dispatchSecrets(
  deps: SecretsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isSecretsRoute(req.method, path)) return null;
  const c = { deps, userId, req, res };
  if (path === SECRETS_PATH) return req.method === 'GET' ? listSecrets(c) : createSecret(c);
  const recordId = SECRET_RECORD_PATH.exec(path)?.[1];
  if (recordId !== undefined) return deleteRecord(c, recordId);
  const routingId = SECRET_ROUTING_PATH.exec(path)?.[1];
  if (routingId !== undefined) return patchRouting(c, routingId);
  const valueId = SECRET_VALUE_PATH.exec(path)?.[1];
  if (valueId !== undefined) return putValue(c, valueId);
  return revokeSecret(c, SECRET_PATH.exec(path)?.[1] ?? '');
}
