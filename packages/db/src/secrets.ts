import type pg from 'pg';

/** How a stored secret is attached to a request. */
export type SecretScheme = 'bearer' | 'basic' | 'header' | 'headers';

/** One header of a `headers` secret: metadata only, the value lives in Vault. */
export interface SecretInjection {
  in: 'header';
  name: string;
  /** False for a non-secret part such as an app id. */
  secret: boolean;
}

/** Lifecycle of a secret row: asked for, value stored in Vault, or withdrawn. */
export type SecretStatus = 'pending' | 'set' | 'revoked';

/** One row of runtime.user_secret. The value itself lives only in Vault, never here. */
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
  /** "Ask me each time" (#45): the egress proxy injects it only while a secret window is open. */
  ask_each_time: boolean;
  /**
   * The owner let routines and other unattended runs use this secret with `exec` `with_secret`
   * (#198). Default false; never true together with `ask_each_time` (a table check).
   */
  allow_unattended: boolean;
  /** The headers of a `headers` secret; empty for every other scheme. */
  injections: SecretInjection[];
}

/** Where a secret applies. Omitted fields keep the column defaults on insert. */
export interface SecretRoutingInput {
  pathPrefixes?: string[];
  agentIds?: string[];
  unscopedDefault?: boolean;
  respectExistingAuth?: boolean;
}

/** Fields of a pending secret request. */
export interface InsertSecretRequestInput extends SecretRoutingInput {
  userId: string;
  name: string;
  host: string;
  scheme: SecretScheme;
  header?: string | null;
  username?: string | null;
  /** Required for the `headers` scheme (2 to 4 entries), empty otherwise. */
  injections?: SecretInjection[];
  reason?: string | null;
  requestedByAgent?: string | null;
  taskId?: string | null;
}

/** Routing fields of one secret to change; omitted fields keep their stored value. */
export interface UpdateSecretRoutingInput extends SecretRoutingInput {
  userId: string;
  secretId: string;
  /**
   * "Ask me each time" (#45). Only the user's own session changes it, so it is not part of
   * {@link SecretRoutingInput}, which the agent's secret request shares: a new request is
   * always stored with the column default (false).
   */
  askEachTime?: boolean;
  /**
   * "Allow routines and unattended runs to use this secret" (#198). Same rule as `askEachTime`:
   * only the owner's session sets it, a new request is always stored with the default (false), and
   * the table refuses a row where both are true.
   */
  allowUnattended?: boolean;
}

/** The live secrets of one user on one host. */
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

/**
 * Insert a pending secret request. Fails with a unique violation (23505) when the user already
 * has a secret of that name, or a live one for that host. Needs INSERT on runtime.user_secret.
 * @param client - client scoped to the user (`withUserContext`).
 * @param input - the request fields; optional ones default to null.
 * @returns the new row.
 */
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
    // pg would send a JS array as a Postgres array, not as jsonb.
    JSON.stringify(input.injections ?? []),
  ]);
  return res.rows[0]!;
}

/**
 * The live (not revoked) secrets of a user on one host, oldest first. Carries the routing fields
 * and the id (the handle the selector uses); never a value.
 * @param client - client scoped to the user.
 * @param input - the tenant id and the host.
 */
export async function listActiveHostSecrets(
  client: pg.PoolClient | pg.Client,
  input: ListActiveHostSecretsInput,
): Promise<UserSecretRow[]> {
  return (await client.query<UserSecretRow>(LIST_ACTIVE_HOST_SQL, [input.userId, input.host])).rows;
}

/**
 * Change the routing fields of a live secret; only the fields given are set, and updated_at
 * always moves. A conflict with another live secret raises unique_violation (23505) with DETAIL
 * naming that secret, and is not caught here. Needs UPDATE on runtime.user_secret.
 * @param client - client scoped to the user.
 * @param input - the tenant id, the secret id and the fields to set.
 * @returns the updated row, or null when no live row matches.
 */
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

/**
 * Every secret of a user, oldest first; only those in `status` when it is given.
 * @param client - client scoped to the user.
 * @param userId - tenant id.
 * @param status - keep only rows in this status; omitted, every row.
 */
export async function listUserSecrets(
  client: pg.PoolClient | pg.Client,
  userId: string,
  status?: SecretStatus,
): Promise<UserSecretRow[]> {
  if (status === undefined) return (await client.query<UserSecretRow>(LIST_SQL, [userId])).rows;
  return (await client.query<UserSecretRow>(LIST_BY_STATUS_SQL, [userId, status])).rows;
}

/**
 * One secret of a user by id.
 * @param client - client scoped to the user.
 * @param userId - tenant id.
 * @param id - the secret row id.
 * @returns the row, or null when it is unknown or belongs to another user.
 */
export async function getUserSecret(
  client: pg.PoolClient | pg.Client,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(GET_SQL, [userId, id])).rows[0] ?? null;
}

/**
 * Mark a pending secret as set (its value is now in Vault). Needs UPDATE on runtime.user_secret.
 * @param client - client scoped to the user.
 * @param userId - tenant id.
 * @param id - the secret row id.
 * @returns the updated row, or null when no pending row matches.
 */
export async function markSecretSet(
  client: pg.PoolClient | pg.Client,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(MARK_SET_SQL, [userId, id])).rows[0] ?? null;
}

/**
 * Mark a secret as revoked, which frees its host for a new secret. Needs UPDATE on
 * runtime.user_secret.
 * @param client - client scoped to the user.
 * @param userId - tenant id.
 * @param id - the secret row id.
 * @returns the updated row, or null when no live row matches.
 */
export async function markSecretRevoked(
  client: pg.PoolClient | pg.Client,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(MARK_REVOKED_SQL, [userId, id])).rows[0] ?? null;
}

/**
 * Delete a revoked secret row. Needs DELETE on runtime.user_secret, which the policy
 * user_secret_delete_revoked_only limits to revoked rows; tenant isolation still applies.
 * @param client - client scoped to the user.
 * @param id - the secret row id.
 * @returns true when a row was deleted, false when none matches (unknown, not revoked, or another user's).
 */
export async function deleteRevokedSecret(
  client: pg.PoolClient | pg.Client,
  id: string,
): Promise<boolean> {
  return ((await client.query(DELETE_REVOKED_SQL, [id])).rowCount ?? 0) > 0;
}

/**
 * Whether the egress proxy would attach secrets that are ticked for `agentId` on the agent's
 * computer right now (#45, #24): false on the user's shared computer while an agent there has root
 * or root was used there, true on the agent's own computer and where no agent has root. The
 * same rule as the Guard's `CheckAgentPlacement` `attached_secrets`. It answers one boolean and
 * nothing about the computers; the tenant is the session's `app.user_id`. Needs EXECUTE on
 * `computer.agent_secrets_attachable` (granted to `agent_worker_secrets`).
 * @param client - client scoped to the user.
 * @param agentId - the calling agent, from trusted step state.
 * @returns true when ticked secrets are attached for the agent.
 */
export async function agentSecretsAttachable(
  client: pg.PoolClient | pg.Client,
  agentId: string,
): Promise<boolean> {
  const res = await client.query<{ attachable: boolean | null }>(
    'SELECT computer.agent_secrets_attachable($1::text::public.ulid) AS attachable',
    [agentId],
  );
  // A missing answer is "no": the fact is never guessed in the agent's favour.
  return res.rows[0]?.attachable === true;
}

/** What the Settings page needs to know about the user's computers to say where a secret works. */
export interface SecretsPlacement {
  /** The user's shared computer, or null when none exists yet. */
  sharedVm: string | null;
  /** A non-isolated agent has root turned on now. */
  rootNow: boolean;
  /** Root was used on the shared computer since its system disk was last replaced. */
  rootBefore: boolean;
  /** Agents with their own computer; any other agent is on the shared one. */
  isolatedAgents: string[];
}

/**
 * The placement facts of the calling user's computers (#125, #24, migration 0332): the same inputs
 * as the Guard's `attached_secrets` rule and `computer.agent_secrets_attachable`, without a
 * setting or a VM state. The tenant is the session's `app.user_id`.
 * Needs EXECUTE on `computer.secrets_placement` (granted to `platform_api_secrets`).
 * @param client - client scoped to the user.
 * @returns the facts, or null when no tenant is set (the function then returns no row).
 */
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
