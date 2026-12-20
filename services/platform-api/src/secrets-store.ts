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

export interface NewSecret {
  name: string;
  host: string;
  scheme: SecretScheme;
  header?: string | undefined;
  username?: string | undefined;
  injections?: UserSecretRow['injections'] | undefined;
  pathPrefixes: string[];
  agentIds: string[];
  unscopedDefault: boolean;
  respectExistingAuth: boolean;
}

export class RouteConflict extends Error {
  constructor(
    readonly secret: string,
    readonly where: string | null,
  ) {
    super('route conflict');
  }
}

export interface RouteClash {
  name: string;
  where: string;
}

const COLUMNS = `id, user_id, name, host, scheme, header, username, status, reason,
  requested_by_agent, task_id, created_at, updated_at, set_at,
  path_prefixes, agent_ids, unscoped_default, respect_existing_auth, injections, ask_each_time,
  allow_unattended`;
const HOST_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended($1::text || '|' || $2::text, 169))`;
const LOCK_SQL = `SELECT ${COLUMNS} FROM runtime.user_secret
  WHERE user_id = $1 AND id = $2 FOR UPDATE`;
const REPLACE_SQL = `UPDATE runtime.user_secret SET status = 'set', set_at = now(),
  updated_at = now() WHERE user_id = $1 AND id = $2 AND status = 'set' RETURNING ${COLUMNS}`;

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
    allowUnattended: row.allow_unattended,
    injections: row.injections,
  };
}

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

export async function lockUserSecret(
  client: pg.PoolClient,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(LOCK_SQL, [userId, id])).rows[0] ?? null;
}

export async function lockLiveSecret(
  client: pg.PoolClient,
  userId: string,
  id: string,
): Promise<UserSecretRow | 'unknown' | 'revoked'> {
  const row = await lockUserSecret(client, userId, id);
  if (row === null) return 'unknown';
  return row.status === 'revoked' ? 'revoked' : row;
}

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

export async function markValueStored(
  client: pg.PoolClient,
  row: UserSecretRow,
): Promise<UserSecretRow> {
  if (row.status === 'pending') return (await markSecretSet(client, row.user_id, row.id)) ?? row;
  return (await client.query<UserSecretRow>(REPLACE_SQL, [row.user_id, row.id])).rows[0] ?? row;
}

export async function markRevoked(
  client: pg.PoolClient,
  row: UserSecretRow,
): Promise<UserSecretRow> {
  return (await markSecretRevoked(client, row.user_id, row.id)) ?? row;
}

function toHostRoute(row: UserSecretRow): HostRoute {
  return {
    ...{ handle: `user.${row.name}`, prefixes: row.path_prefixes, agents: row.agent_ids },
    ...{ unscopedDefault: row.unscoped_default, respectExistingAuth: row.respect_existing_auth },
    askEachTime: row.ask_each_time,
  } as HostRoute;
}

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

export async function hostWrite(
  client: pg.PoolClient,
  row: UserSecretRow,
  keep: boolean,
): Promise<{ routes: HostRoute[]; generation: bigint }> {
  const routes = await hostRoutes(client, row, keep);
  return { routes, generation: await hostGeneration(client) };
}

export function canonicalPrefixes(prefixes: string[], host: string): string[] {
  return prefixes.map((raw) => {
    const res = normalizePrefix(raw, host);
    return res.ok ? res.prefix : raw;
  });
}

const GENERATION_SQL = `SELECT nextval('runtime.user_secret_generation_seq')::bigint AS generation`;

export async function hostGeneration(client: pg.PoolClient): Promise<bigint> {
  const { rows } = await client.query<{ generation: string }>(GENERATION_SQL);
  return BigInt(rows[0]?.generation ?? 1);
}

function sharedKey(input: Pick<NewSecret, 'pathPrefixes'>, other: UserSecretRow): string {
  const prefix = input.pathPrefixes.find((p) => other.path_prefixes.includes(p));
  return prefix === undefined ? 'the host default' : `prefix ${prefix}`;
}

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
