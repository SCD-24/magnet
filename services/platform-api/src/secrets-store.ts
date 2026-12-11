import type { SecretSummary } from '@magnet/api-contract/secrets';
import { normalizePrefix, routingConflict } from '@magnet/api-contract';
import type { UpdateSecretRoutingRequest } from '@magnet/api-contract/secrets';
import {
  insertSecretRequest,
  listActiveHostSecrets,
  markSecretRevoked,
  markSecretSet,
  updateSecretRouting,
  withUserContext,
} from '@magnet/db';
import type { SecretScheme, SecretStatus, UserSecretRow } from '@magnet/db';
import type { HostRoute } from '@magnet/guard-proto';
import type pg from 'pg';
import { taskCreatedOf } from './task-created.js';

/** Fields of a secret created directly by its owner; the value is not one of them. */
export interface NewSecret {
  name: string;
  host: string;
  scheme: SecretScheme;
  header?: string | undefined;
  username?: string | undefined;
  /** The headers of a `headers` secret. */
  injections?: UserSecretRow['injections'] | undefined;
  pathPrefixes: string[];
  agentIds: string[];
  unscopedDefault: boolean;
  respectExistingAuth: boolean;
}

/** A write that clashes with a live secret's route; the message names that secret. */
export class RouteConflict extends Error {
  constructor(
    readonly secret: string,
    readonly where: string | null,
  ) {
    super('route conflict');
  }
}

/** The live secret a new one would clash with, and where: a path prefix or the host default. */
export interface RouteClash {
  name: string;
  where: string;
}

const COLUMNS = `id, user_id, name, host, scheme, header, username, status, reason,
  requested_by_agent, task_id, created_at, updated_at, set_at,
  path_prefixes, agent_ids, unscoped_default, respect_existing_auth, injections, ask_each_time`;
/** The route trigger's per-(user, host) advisory lock (migration 0169, seed 169), same key. */
const HOST_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended($1::text || '|' || $2::text, 169))`;
const LOCK_SQL = `SELECT ${COLUMNS} FROM runtime.user_secret
  WHERE user_id = $1 AND id = $2 FOR UPDATE`;
const REPLACE_SQL = `UPDATE runtime.user_secret SET status = 'set', set_at = now(),
  updated_at = now() WHERE user_id = $1 AND id = $2 AND status = 'set' RETURNING ${COLUMNS}`;

/**
 * A row as the API lists it. The row never holds the value, so none can leak through here.
 * @param row - the stored row.
 */
export function toSummary(row: UserSecretRow): SecretSummary {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    scheme: row.scheme,
    status: row.status,
    reason: row.reason,
    requestedByAgent: row.requested_by_agent,
    taskId: row.task_id,
    createdAt: row.created_at.toISOString(),
    setAt: row.set_at?.toISOString() ?? null,
    pathPrefixes: row.path_prefixes,
    agentIds: row.agent_ids,
    unscopedDefault: row.unscoped_default,
    respectExistingAuth: row.respect_existing_auth,
    askEachTime: row.ask_each_time,
    injections: row.injections,
  };
}

/**
 * Keep the rows with the given status and task.
 * @param rows - the caller's rows.
 * @param status - keep only this status when given.
 * @param taskId - keep only this task's rows when given.
 */
export function filterSecrets(
  rows: UserSecretRow[],
  status: SecretStatus | undefined,
  taskId: string | undefined,
): UserSecretRow[] {
  return rows.filter(
    (r) =>
      (status === undefined || r.status === status) &&
      (taskId === undefined || r.task_id === taskId),
  );
}

/**
 * The listed rows ({@link filterSecrets}) as summaries, each with the thread of its task, so a
 * chat shows a pending request whose task is older than the history it loaded. The task.created
 * events are read as the pool's own role (platform_api_reader) under the user's RLS context, in
 * their own transaction: platform_api_secrets may not read the event log.
 * @param pool - connection pool.
 * @param userId - tenant id.
 * @param rows - the caller's rows.
 * @param filters - the list's status and task filters.
 */
export async function listedSummaries(
  pool: pg.Pool,
  userId: string,
  rows: UserSecretRow[],
  filters: [SecretStatus | undefined, string | undefined],
): Promise<SecretSummary[]> {
  const listed = filterSecrets(rows, ...filters);
  const tasks = listed.flatMap((r) => r.task_id ?? []);
  const created =
    tasks.length === 0 ? [] : await withUserContext(pool, userId, (c) => taskCreatedOf(c, tasks));
  const threads = new Map(created.map((t) => [t.task_id, t.thread_id]));
  return listed.map((r) => ({ ...toSummary(r), threadId: threads.get(r.task_id ?? '') ?? null }));
}

/**
 * Read one of the user's secrets and lock it until the transaction ends, so a concurrent revoke
 * or replace waits for this one.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param userId - tenant id.
 * @param id - the secret row id (a uuid).
 * @returns the row, or null when it is unknown or another user's.
 */
export async function lockUserSecret(
  client: pg.PoolClient,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(LOCK_SQL, [userId, id])).rows[0] ?? null;
}

/**
 * {@link lockUserSecret} for a write that needs a live row.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param userId - tenant id.
 * @param id - the secret row id (a uuid).
 * @returns the locked row, 'unknown' when there is none, or 'revoked'.
 */
export async function lockLiveSecret(
  client: pg.PoolClient,
  userId: string,
  id: string,
): Promise<UserSecretRow | 'unknown' | 'revoked'> {
  const row = await lockUserSecret(client, userId, id);
  if (row === null) return 'unknown';
  return row.status === 'revoked' ? 'revoked' : row;
}

/**
 * Insert a secret as already set. The caller then stores the value and lets the transaction
 * roll back when that fails: the role has no DELETE, so a rollback is the only way to undo this.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param userId - tenant id.
 * @param input - the secret's metadata.
 * @returns the new row.
 */
export async function insertSetSecret(
  client: pg.PoolClient,
  userId: string,
  input: NewSecret,
): Promise<UserSecretRow> {
  const { name, host, scheme } = input;
  const header = input.header ?? null;
  const username = input.username ?? null;
  const pending = await insertSecretRequest(client, {
    ...{ userId, name, host, scheme },
    ...{ header, username, injections: input.injections ?? [] },
    ...{ pathPrefixes: input.pathPrefixes, agentIds: input.agentIds },
    ...{ unscopedDefault: input.unscopedDefault, respectExistingAuth: input.respectExistingAuth },
  });
  const set = await markSecretSet(client, userId, pending.id);
  return set ?? pending;
}

/**
 * Mark a pending or already set secret as set now, once its value is in Vault.
 * @param client - a client running under the user's RLS context.
 * @param row - the locked row; not revoked.
 * @returns the updated row.
 */
export async function markValueStored(
  client: pg.PoolClient,
  row: UserSecretRow,
): Promise<UserSecretRow> {
  if (row.status === 'pending') return (await markSecretSet(client, row.user_id, row.id)) ?? row;
  return (await client.query<UserSecretRow>(REPLACE_SQL, [row.user_id, row.id])).rows[0] ?? row;
}

/**
 * Mark a secret revoked. A row that is already revoked is returned unchanged.
 * @param client - a client running under the user's RLS context.
 * @param row - the locked row.
 * @returns the revoked row.
 */
export async function markRevoked(
  client: pg.PoolClient,
  row: UserSecretRow,
): Promise<UserSecretRow> {
  return (await markSecretRevoked(client, row.user_id, row.id)) ?? row;
}

/** A row as the gateway's host index stores it; the handle is the secret's `user.<name>`. */
function toHostRoute(row: UserSecretRow): HostRoute {
  return {
    ...{ handle: `user.${row.name}`, prefixes: row.path_prefixes, agents: row.agent_ids },
    ...{ unscopedDefault: row.unscoped_default, respectExistingAuth: row.respect_existing_auth },
    askEachTime: row.ask_each_time,
  } as HostRoute;
}

/**
 * The routes of the user's set secrets on a row's host once this write is done: every other set
 * secret, plus the row itself when `keep` is true (a value is being stored) and not when it is
 * being revoked. Pending and revoked rows never route.
 *
 * Takes the host's per-(user, host) advisory lock first, held to the end of the transaction, so
 * the read, the gateway write that follows it and the commit are one unit per host: a concurrent
 * writer of the same host waits and then reads what this one committed. The route trigger only
 * takes this lock when a routing column changes, so a write of `ask_each_time` alone, a value
 * upload or a revoke would otherwise read stale routes and the last gateway write would win.
 * @param client - a client running under the user's RLS context.
 * @param row - the locked row the write is about.
 * @param keep - whether the row itself is a route after the write.
 */
export async function hostRoutes(
  client: pg.PoolClient,
  row: UserSecretRow,
  keep: boolean,
): Promise<HostRoute[]> {
  await client.query(HOST_LOCK_SQL, [row.user_id, row.host]);
  const rows = await listActiveHostSecrets(client, { userId: row.user_id, host: row.host });
  const routes = rows.filter((r) => (r.id === row.id ? keep : r.status === 'set'));
  return routes.map(toHostRoute);
}

/**
 * What a gateway write for the row's host carries: the host's routes after the write, and a fresh
 * generation. Locks the host ({@link hostRoutes}) first, so the generation is taken under it.
 * @param client - a client running under the user's RLS context.
 * @param row - the locked row the write is about.
 * @param keep - whether the row itself is a route after the write.
 */
export async function hostWrite(
  client: pg.PoolClient,
  row: UserSecretRow,
  keep: boolean,
): Promise<{ routes: HostRoute[]; generation: bigint }> {
  const routes = await hostRoutes(client, row, keep);
  return { routes, generation: await hostGeneration(client, row) };
}

/** The prefixes in canonical form for the host (the schema already validated them). */
export function canonicalPrefixes(prefixes: string[], host: string): string[] {
  return prefixes.map((raw) => {
    const res = normalizePrefix(raw, host);
    return res.ok ? res.prefix : raw;
  });
}

/**
 * Counts per (user, host): the next generation is the larger of the database clock in microseconds
 * and the last one handed out plus one (migration 0331), so a clock that steps back never lowers it.
 */
const GENERATION_SQL = `INSERT INTO runtime.user_secret_host_generation AS g (user_id, host, generation)
  VALUES ($1, $2, (extract(epoch FROM clock_timestamp()) * 1000000)::bigint)
  ON CONFLICT (user_id, host) DO UPDATE
    SET generation = GREATEST(EXCLUDED.generation, g.generation + 1)
  RETURNING generation`;

/**
 * The write generation for the gateway call that follows: GREATEST(database clock in microseconds,
 * last generation of this host + 1), stored per (user, host). Take it after {@link hostRoutes} has
 * locked the host: writers of one host then run one at a time, so a later lock holder always gets
 * a higher number, even when the database clock stepped back. The gateway refuses a write that
 * carries a lower number than the host index or credential it finds, so a timed-out request that
 * lands late cannot overwrite a newer change. (About 1.8e15 today, inside the exact range of a JS
 * number until the year 2255.)
 * @param client - the client that holds the host lock.
 * @param at - the user and the host the write is about.
 * @returns the generation, above zero.
 */
export async function hostGeneration(
  client: pg.PoolClient,
  at: { user_id: string; host: string },
): Promise<bigint> {
  const { rows } = await client.query<{ generation: string }>(GENERATION_SQL, [
    at.user_id,
    at.host,
  ]);
  return BigInt(rows[0]?.generation ?? 1);
}

/** The first key two secrets share: a prefix, else the host default. */
function sharedKey(input: Pick<NewSecret, 'pathPrefixes'>, other: UserSecretRow): string {
  const prefix = input.pathPrefixes.find((p) => other.path_prefixes.includes(p));
  return prefix === undefined ? 'the host default' : `prefix ${prefix}`;
}

/**
 * The live secret on the host that a new secret would clash with, if any.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant id.
 * @param input - the new secret, or the routing a secret would get.
 * @param exceptId - a row to leave out: the secret being changed.
 */
export async function findRouteClash(
  client: pg.PoolClient,
  userId: string,
  input: Pick<NewSecret, 'host' | 'pathPrefixes' | 'agentIds' | 'unscopedDefault'>,
  exceptId?: string,
): Promise<RouteClash | null> {
  const live = await listActiveHostSecrets(client, { userId, host: input.host });
  const other = live.find(
    (r) =>
      r.id !== exceptId &&
      routingConflict(input, {
        ...{ pathPrefixes: r.path_prefixes, agentIds: r.agent_ids },
        unscopedDefault: r.unscoped_default,
      }),
  );
  return other === undefined ? null : { name: other.name, where: sharedKey(input, other) };
}

/**
 * Change the routing of a locked live secret. A clash with another live secret on its host
 * throws a {@link RouteConflict} and nothing is written.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param row - the locked row; not revoked.
 * @param patch - the fields to change; prefixes are made canonical for the row's host here.
 * @returns the updated row.
 */
export async function changeRouting(
  client: pg.PoolClient,
  row: UserSecretRow,
  patch: UpdateSecretRoutingRequest,
): Promise<UserSecretRow> {
  const prefixes = patch.pathPrefixes;
  const set =
    prefixes === undefined
      ? patch
      : { ...patch, pathPrefixes: canonicalPrefixes(prefixes, row.host) };
  const next = {
    host: row.host,
    pathPrefixes: set.pathPrefixes ?? row.path_prefixes,
    agentIds: set.agentIds ?? row.agent_ids,
    unscopedDefault: set.unscopedDefault ?? row.unscoped_default,
  };
  const clash = await findRouteClash(client, row.user_id, next, row.id);
  if (clash !== null) throw new RouteConflict(clash.name, clash.where);
  const update = { userId: row.user_id, secretId: row.id, ...set };
  return (await updateSecretRouting(client, update)) ?? row;
}
