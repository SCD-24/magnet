import type pg from 'pg';

export type SecretScheme = 'bearer' | 'basic' | 'header' | 'headers';

export interface SecretInjection {
  in: 'header';
  name: string;
  secret: boolean;
}

export type SecretStatus = 'pending' | 'set' | 'revoked';

export interface UserSecretRow {
  id: string;
  user_id: string;
  name: string;
  host: string;
  scheme: SecretScheme;
  header: string | null;
  username: string | null;
  status: SecretStatus;
  reason: string | null;
  requested_by_agent: string | null;
  task_id: string | null;
  created_at: Date;
  updated_at: Date;
  set_at: Date | null;
  path_prefixes: string[];
  agent_ids: string[];
  unscoped_default: boolean;
  respect_existing_auth: boolean;
  ask_each_time: boolean;
  allow_unattended: boolean;
  injections: SecretInjection[];
}

export interface SecretRoutingInput {
  pathPrefixes?: string[];
  agentIds?: string[];
  unscopedDefault?: boolean;
  respectExistingAuth?: boolean;
}

export interface InsertSecretRequestInput extends SecretRoutingInput {
  userId: string;
  name: string;
  host: string;
  scheme: SecretScheme;
  header?: string | null;
  username?: string | null;
  injections?: SecretInjection[];
  reason?: string | null;
  requestedByAgent?: string | null;
  taskId?: string | null;
}

export interface UpdateSecretRoutingInput extends SecretRoutingInput {
  userId: string;
  secretId: string;
  askEachTime?: boolean;
  allowUnattended?: boolean;
}

export interface ListActiveHostSecretsInput {
  userId: string;
  host: string;
}

const COLUMNS = `id, user_id, name, host, scheme, header, username, status, reason,
  requested_by_agent, task_id, created_at, updated_at, set_at,
  path_prefixes, agent_ids, unscoped_default, respect_existing_auth, injections, ask_each_time,
  allow_unattended`;
const INSERT_SQL = `INSERT INTO runtime.user_secret
  (user_id, name, host, scheme, header, username, reason, requested_by_agent, task_id,
    path_prefixes, agent_ids, unscoped_default, respect_existing_auth, injections)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING ${COLUMNS}`;
const ROUTING_COLUMNS: [keyof SecretRoutingInput | 'askEachTime' | 'allowUnattended', string][] = [
  ['pathPrefixes', 'path_prefixes'],
  ['agentIds', 'agent_ids'],
  ['unscopedDefault', 'unscoped_default'],
  ['respectExistingAuth', 'respect_existing_auth'],
  ['askEachTime', 'ask_each_time'],
  ['allowUnattended', 'allow_unattended'],
];
const LIST_ACTIVE_HOST_SQL = `SELECT ${COLUMNS} FROM runtime.user_secret
  WHERE user_id = $1 AND host = $2 AND status <> 'revoked' ORDER BY created_at, name`;
const LIST_SQL = `SELECT ${COLUMNS} FROM runtime.user_secret
  WHERE user_id = $1 ORDER BY created_at, name`;
const LIST_BY_STATUS_SQL = `SELECT ${COLUMNS} FROM runtime.user_secret
  WHERE user_id = $1 AND status = $2 ORDER BY created_at, name`;
const GET_SQL = `SELECT ${COLUMNS} FROM runtime.user_secret WHERE user_id = $1 AND id = $2`;
const MARK_SET_SQL = `UPDATE runtime.user_secret SET status = 'set', set_at = now(), updated_at = now()
  WHERE user_id = $1 AND id = $2 AND status = 'pending' RETURNING ${COLUMNS}`;
const MARK_REVOKED_SQL = `UPDATE runtime.user_secret SET status = 'revoked', updated_at = now()
  WHERE user_id = $1 AND id = $2 AND status <> 'revoked' RETURNING ${COLUMNS}`;
const DELETE_REVOKED_SQL = `DELETE FROM runtime.user_secret
  WHERE id = $1 AND status = 'revoked' RETURNING id`;

export async function insertSecretRequest(
  client: pg.PoolClient | pg.Client,
  input: InsertSecretRequestInput,
): Promise<UserSecretRow> {
  const res = await client.query<UserSecretRow>(INSERT_SQL, [
    input.userId,
    input.name,
    input.host,
    input.scheme,
    input.header ?? null,
    input.username ?? null,
    input.reason ?? null,
    input.requestedByAgent ?? null,
    input.taskId ?? null,
    input.pathPrefixes ?? [],
    input.agentIds ?? [],
    input.unscopedDefault ?? false,
    input.respectExistingAuth ?? false,
    JSON.stringify(input.injections ?? []),
  ]);
  return res.rows[0]!;
}

export async function listActiveHostSecrets(
  client: pg.PoolClient | pg.Client,
  input: ListActiveHostSecretsInput,
): Promise<UserSecretRow[]> {
  return (await client.query<UserSecretRow>(LIST_ACTIVE_HOST_SQL, [input.userId, input.host])).rows;
}

export async function updateSecretRouting(
  client: pg.PoolClient | pg.Client,
  input: UpdateSecretRoutingInput,
): Promise<UserSecretRow | null> {
  const sets = ['updated_at = now()'];
  const params: unknown[] = [input.userId, input.secretId];
  for (const [field, column] of ROUTING_COLUMNS) {
    const value = input[field];
    if (value === undefined) continue;
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  }
  const sql = `UPDATE runtime.user_secret SET ${sets.join(', ')}
    WHERE user_id = $1 AND id = $2 AND status <> 'revoked' RETURNING ${COLUMNS}`;
  return (await client.query<UserSecretRow>(sql, params)).rows[0] ?? null;
}

export async function listUserSecrets(
  client: pg.PoolClient | pg.Client,
  userId: string,
  status?: SecretStatus,
): Promise<UserSecretRow[]> {
  if (status === undefined) return (await client.query<UserSecretRow>(LIST_SQL, [userId])).rows;
  return (await client.query<UserSecretRow>(LIST_BY_STATUS_SQL, [userId, status])).rows;
}

export async function getUserSecret(
  client: pg.PoolClient | pg.Client,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(GET_SQL, [userId, id])).rows[0] ?? null;
}

export async function markSecretSet(
  client: pg.PoolClient | pg.Client,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(MARK_SET_SQL, [userId, id])).rows[0] ?? null;
}

export async function markSecretRevoked(
  client: pg.PoolClient | pg.Client,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(MARK_REVOKED_SQL, [userId, id])).rows[0] ?? null;
}

export async function deleteRevokedSecret(
  client: pg.PoolClient | pg.Client,
  id: string,
): Promise<boolean> {
  return ((await client.query(DELETE_REVOKED_SQL, [id])).rowCount ?? 0) > 0;
}

export async function agentSecretsAttachable(
  client: pg.PoolClient | pg.Client,
  agentId: string,
): Promise<boolean> {
  const res = await client.query<{ attachable: boolean | null }>(
    'SELECT computer.agent_secrets_attachable($1::text::public.ulid) AS attachable',
    [agentId],
  );
  return res.rows[0]?.attachable === true;
}

export interface SecretsPlacement {
  sharedVm: string | null;
  rootNow: boolean;
  rootBefore: boolean;
  isolatedAgents: string[];
}

export async function secretsPlacement(
  client: pg.PoolClient | pg.Client,
): Promise<SecretsPlacement | null> {
  const res = await client.query<{
    shared_vm: string | null;
    root_now: boolean;
    root_before: boolean;
    isolated_agents: string[];
  }>('SELECT shared_vm, root_now, root_before, isolated_agents FROM computer.secrets_placement()');
  const row = res.rows[0];
  if (row === undefined) return null;
  return {
    sharedVm: row.shared_vm,
    rootNow: row.root_now,
    rootBefore: row.root_before,
    isolatedAgents: row.isolated_agents,
  };
}
