import type pg from 'pg';
import { ulid } from 'ulid';
import {
  MAX_ROUTINES_PER_USER,
  RoutineStoreError,
  toJson,
  validateFields,
  validateName,
  validatePrompt,
  validateDelivery,
  validateSchedule,
  validateShape,
  type PromptAuthor,
  type RoutineDelivery,
  type RoutineFields,
  type RoutineJson,
  type RoutineRow,
} from './routines-store-core.js';

export * from './routines-store-core.js';

const MICROS_PER_SECOND = 1_000_000;
const COLUMNS = `id, agent_id, name, kind, cron, timezone, event_filter, prompt, enabled,
  delivery, delivery_room_id, paused_by, created_at, updated_at,
  (extract(epoch FROM updated_at) * ${String(MICROS_PER_SECOND)})::bigint AS version`;
const AGENT_OWNED_SQL = 'SELECT 1 FROM registry.agent WHERE id = $1 AND owner_id = $2';
const ROOM_MEMBER_SQL = `SELECT 1 FROM runtime.room r
  JOIN runtime.room_member m ON m.room_id = r.id
  WHERE r.id = $1 AND r.user_id = $2 AND m.agent_id = $3 AND r.archived_at IS NULL`;
const LIST_SQL = `SELECT ${COLUMNS} FROM scheduling.routine
  WHERE user_id = $1 AND ($2::text IS NULL OR agent_id = $2) AND ($3::text IS NULL OR id < $3)
  ORDER BY id DESC LIMIT $4`;
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
const COUNT_SQL = 'SELECT count(*)::int AS n FROM scheduling.routine WHERE user_id = $1';
const BY_REQUEST_SQL = `SELECT ${COLUMNS} FROM scheduling.routine
  WHERE user_id = $1 AND created_request_id = $2`;
const INSERT_SQL = `INSERT INTO scheduling.routine
  (id, user_id, agent_id, name, kind, cron, timezone, event_filter, prompt, enabled,
   prompt_author, created_request_id, delivery, delivery_room_id, paused_by)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15)
  RETURNING ${COLUMNS}`;
const LOCK_ROW_SQL = `SELECT ${COLUMNS} FROM scheduling.routine
  WHERE id = $1 AND user_id = $2 AND ($3::text IS NULL OR agent_id = $3) FOR UPDATE`;
const UPDATE_SQL = `UPDATE scheduling.routine
  SET name = $3, cron = $4, timezone = $5, event_filter = $6::jsonb, prompt = $7, enabled = $8,
      prompt_author = CASE WHEN $9::boolean THEN $10 ELSE prompt_author END,
      delivery = $11, delivery_room_id = $12, paused_by = $13,
      updated_at = clock_timestamp()
  WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`;
// A grant is bound by spec_hash to the agent, kind, event filter and prompt (routineSpecHash). The
// schedule, timezone and delivery are not in it, so a change to one of them revokes the active
// grant here instead (infosec L2). Needs revoked_at UPDATE on routine_grant, which the roles that
// update a routine through this store have; routine_grant_revoke_once lets only a first revoke by.
const REVOKE_GRANT_SQL = `UPDATE scheduling.routine_grant
  SET revoked_at = extract(epoch FROM clock_timestamp())::bigint
  WHERE routine_id = $1 AND user_id = $2 AND revoked_at IS NULL`;
const DELETE_SQL = `DELETE FROM scheduling.routine
  WHERE id = $1 AND user_id = $2 AND ($3::text IS NULL OR agent_id = $3)`;

const jsonOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : JSON.stringify(value);

const notFound = (what: string): RoutineStoreError =>
  new RoutineStoreError('not_found', `${what} not found`);

/** The room id to store: the given one for `room` delivery, null for any other. */
const storedRoomId = (
  delivery: RoutineDelivery,
  roomId: string | null | undefined,
): string | null => (delivery === 'room' ? (roomId ?? null) : null);

/** Input of {@link createRoutine}. */
export interface CreateRoutineInput extends RoutineFields {
  userId: string;
  agentId: string;
  promptAuthor: PromptAuthor;
  /** Idempotency key: a retried create with the same key returns the first routine. */
  requestId?: string;
}

/** Fields {@link updateRoutine} may change. */
export type RoutinePatch = Partial<Omit<RoutineFields, 'kind'>>;

/** Input of {@link updateRoutine}. */
export interface UpdateRoutineInput {
  userId: string;
  /** When set, only a routine of this agent is visible. */
  agentId?: string;
  routineId: string;
  patch: RoutinePatch;
  /** Version the caller last saw; a mismatch is a `conflict`. */
  expectedVersion?: number;
  /**
   * Who makes the change: recorded as the prompt author when the patch changes the prompt, and
   * as `paused_by` when it switches the routine off.
   */
  promptAuthor: PromptAuthor;
  /**
   * The caller is an unattended run: it may not switch on a routine that is off unless an agent
   * switched it off (#544). A routine with no recorded pauser counts as paused by the user.
   */
  unattended?: boolean;
}

/** Input of {@link listRoutines}. */
export interface ListRoutinesInput {
  userId: string;
  agentId?: string;
  /** Cursor: only routines with an id below this. */
  after?: string;
  limit?: number;
}

/** Input of {@link deleteRoutine}. */
export interface DeleteRoutineInput {
  userId: string;
  agentId?: string;
  routineId: string;
}

/** Throws `invalid` (delivery_room_id) unless the room is the user's and the agent a member. */
async function assertRoomMember(
  c: pg.PoolClient,
  userId: string,
  agentId: string,
  roomId: string,
): Promise<void> {
  const r = await c.query(ROOM_MEMBER_SQL, [roomId, userId, agentId]);
  if ((r.rowCount ?? 0) === 0) {
    const message = 'delivery_room_id must be a room of yours that the agent is in';
    throw new RoutineStoreError('invalid', message, { field: 'delivery_room_id' });
  }
}

async function assertAgentOwned(c: pg.PoolClient, userId: string, agentId: string): Promise<void> {
  const r = await c.query(AGENT_OWNED_SQL, [agentId, userId]);
  if ((r.rowCount ?? 0) === 0) throw notFound('agent');
}

/**
 * List a user's routines, newest first, optionally only one agent's.
 * @param c - client already inside a user-context transaction.
 * @param input - user, optional agent scope, paging.
 * @throws RoutineStoreError `not_found` when the scoped agent is not the user's.
 */
export async function listRoutines(
  c: pg.PoolClient,
  input: ListRoutinesInput,
): Promise<RoutineJson[]> {
  const { userId, agentId, after, limit = MAX_ROUTINES_PER_USER } = input;
  if (agentId !== undefined) await assertAgentOwned(c, userId, agentId);
  const params = [userId, agentId ?? null, after ?? null, limit];
  const rows = await c.query<RoutineRow>(LIST_SQL, params);
  const now = new Date();
  return rows.rows.map((r) => toJson(r, now));
}

async function findByRequest(
  c: pg.PoolClient,
  input: CreateRoutineInput,
): Promise<RoutineJson | null> {
  if (input.requestId === undefined) return null;
  const found = await c.query<RoutineRow>(BY_REQUEST_SQL, [input.userId, input.requestId]);
  const row = found.rows[0];
  if (row === undefined) return null;
  if (row.agent_id !== input.agentId) {
    throw new RoutineStoreError('conflict', 'request id already used by another routine');
  }
  return toJson(row, new Date());
}

async function assertUnderCap(c: pg.PoolClient, userId: string): Promise<void> {
  const count = await c.query<{ n: number }>(COUNT_SQL, [userId]);
  if ((count.rows[0]?.n ?? 0) >= MAX_ROUTINES_PER_USER) {
    const message = `at most ${String(MAX_ROUTINES_PER_USER)} routines per user`;
    throw new RoutineStoreError('limit', message);
  }
}

async function insertRow(c: pg.PoolClient, i: CreateRoutineInput): Promise<RoutineRow> {
  const params = [ulid(), i.userId, i.agentId, i.name, i.kind, i.cron, i.timezone];
  const delivery = i.delivery ?? 'chat';
  const inserted = await c.query<RoutineRow>(INSERT_SQL, [
    ...params,
    jsonOrNull(i.eventFilter),
    i.prompt,
    i.enabled,
    i.promptAuthor,
    i.requestId ?? null,
    delivery,
    storedRoomId(delivery, i.deliveryRoomId),
    i.enabled ? null : i.promptAuthor,
  ]);
  const row = inserted.rows[0];
  if (row === undefined) throw new Error('routine insert returned no row');
  return row;
}

/**
 * Create a routine. Serialised per user so the cap cannot be exceeded by concurrent creates;
 * a repeated `requestId` returns the routine it created first.
 * @param c - client already inside a user-context transaction.
 * @param input - fields, owner, author and optional idempotency key.
 * @throws RoutineStoreError `invalid`, `not_found` (agent), `limit`, or `conflict` (request id).
 */
export async function createRoutine(
  c: pg.PoolClient,
  input: CreateRoutineInput,
): Promise<RoutineJson> {
  validateFields(input);
  await assertAgentOwned(c, input.userId, input.agentId);
  if (input.delivery === 'room' && input.deliveryRoomId != null) {
    await assertRoomMember(c, input.userId, input.agentId, input.deliveryRoomId);
  }
  // Serialise a user's creates so the limit cannot be exceeded by concurrent requests.
  await c.query(LOCK_SQL, [input.userId]);
  const existing = await findByRequest(c, input);
  if (existing !== null) return existing;
  await assertUnderCap(c, input.userId);
  return toJson(await insertRow(c, input), new Date());
}

function merged(row: RoutineRow, patch: RoutinePatch): RoutineRow {
  const delivery = patch.delivery ?? row.delivery;
  const roomId = patch.deliveryRoomId === undefined ? row.delivery_room_id : patch.deliveryRoomId;
  return {
    ...row,
    name: patch.name ?? row.name,
    cron: patch.cron === undefined ? row.cron : patch.cron,
    timezone: patch.timezone ?? row.timezone,
    event_filter: patch.eventFilter === undefined ? row.event_filter : patch.eventFilter,
    prompt: patch.prompt ?? row.prompt,
    enabled: patch.enabled ?? row.enabled,
    delivery,
    delivery_room_id: storedRoomId(delivery, roomId),
  };
}

/** Revoke the routine's active grant when the update changes schedule, timezone or delivery. */
async function revokeGrantOnTriggerChange(
  c: pg.PoolClient,
  userId: string,
  row: RoutineRow,
  next: RoutineRow,
): Promise<void> {
  const changed =
    row.cron !== next.cron ||
    row.timezone !== next.timezone ||
    row.delivery !== next.delivery ||
    row.delivery_room_id !== next.delivery_room_id;
  if (changed) await c.query(REVOKE_GRANT_SQL, [row.id, userId]);
}

function validatePatch(patch: RoutinePatch, next: RoutineRow): void {
  if (patch.name !== undefined) validateName(patch.name);
  if (patch.prompt !== undefined) validatePrompt(patch.prompt);
  validateShape({ kind: next.kind, cron: next.cron, eventFilter: next.event_filter });
  if (patch.cron !== undefined || patch.timezone !== undefined) {
    validateSchedule(next.cron, next.timezone);
  }
  validateDelivery(next.delivery, next.delivery_room_id);
}

async function lockRow(
  c: pg.PoolClient,
  i: { userId: string; agentId?: string; routineId: string },
): Promise<RoutineRow> {
  const found = await c.query<RoutineRow>(LOCK_ROW_SQL, [i.routineId, i.userId, i.agentId ?? null]);
  const row = found.rows[0];
  if (row === undefined) throw notFound('routine');
  return row;
}

async function save(
  c: pg.PoolClient,
  userId: string,
  n: RoutineRow,
  author: { changed: boolean; value: PromptAuthor },
  pausedBy: PromptAuthor | null,
): Promise<RoutineJson> {
  const params = [n.id, userId, n.name, n.cron, n.timezone];
  const saved = await c.query<RoutineRow>(UPDATE_SQL, [
    ...params,
    jsonOrNull(n.event_filter),
    n.prompt,
    n.enabled,
    author.changed,
    author.value,
    n.delivery,
    n.delivery_room_id,
    pausedBy,
  ]);
  const out = saved.rows[0];
  if (out === undefined) throw notFound('routine');
  return toJson(out, new Date());
}

/** True for a pauser that is an agent (`agent:<id>`); `user` and an unknown pauser are not. */
const pausedByAgent = (by: string | null): boolean => by?.startsWith('agent:') === true;

/** Throws `paused_by_user` when an unattended run would switch on a routine a user paused. */
function assertMayEnable(row: RoutineRow, input: UpdateRoutineInput): void {
  const enabling = input.patch.enabled === true && !row.enabled;
  if (input.unattended === true && enabling && !pausedByAgent(row.paused_by)) {
    const message = 'the user paused this routine; only the user can resume it';
    throw new RoutineStoreError('paused_by_user', message);
  }
}

/**
 * The `paused_by` to store: none when on; the actor when it switches the routine off now, or when
 * the user pauses a routine an agent paused (an agent never takes over a user's pause); else kept.
 */
function pausedBy(row: RoutineRow, next: RoutineRow, actor: PromptAuthor): PromptAuthor | null {
  if (next.enabled) return null;
  return row.enabled || actor === 'user' ? actor : row.paused_by;
}

/**
 * Update a routine. A patch that carries a prompt records `promptAuthor` as the author.
 * @param c - client already inside a user-context transaction.
 * @param input - target, patch, optional expected version and author.
 * @throws RoutineStoreError `invalid`, `not_found`, or `conflict` (stale `expectedVersion`; the
 *   error detail carries the current routine).
 */
export async function updateRoutine(
  c: pg.PoolClient,
  input: UpdateRoutineInput,
): Promise<RoutineJson> {
  if (Object.values(input.patch).every((v) => v === undefined)) {
    throw new RoutineStoreError('invalid', 'no fields to update');
  }
  const row = await lockRow(c, input);
  if (input.expectedVersion !== undefined && input.expectedVersion !== Number(row.version)) {
    const detail = { routine: toJson(row, new Date()) };
    throw new RoutineStoreError('conflict', 'routine was changed; reload it', detail);
  }
  assertMayEnable(row, input);
  const next = merged(row, input.patch);
  validatePatch(input.patch, next);
  const deliveryChanged =
    input.patch.delivery !== undefined || input.patch.deliveryRoomId !== undefined;
  if (deliveryChanged && next.delivery_room_id !== null) {
    await assertRoomMember(c, input.userId, row.agent_id, next.delivery_room_id);
  }
  await revokeGrantOnTriggerChange(c, input.userId, row, next);
  const author = { changed: input.patch.prompt !== undefined, value: input.promptAuthor };
  return save(c, input.userId, next, author, pausedBy(row, next, input.promptAuthor));
}

/**
 * Delete a routine.
 * @param c - client already inside a user-context transaction.
 * @param input - user, optional agent scope, routine id.
 * @throws RoutineStoreError `not_found` when no such routine is visible.
 */
export async function deleteRoutine(c: pg.PoolClient, input: DeleteRoutineInput): Promise<void> {
  const r = await c.query(DELETE_SQL, [input.routineId, input.userId, input.agentId ?? null]);
  if ((r.rowCount ?? 0) === 0) throw notFound('routine');
}
