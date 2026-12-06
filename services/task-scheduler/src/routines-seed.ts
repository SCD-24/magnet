/**
 * Shared fixtures of the routine suites: every row is seeded, read and removed through the
 * service role that owns that path in production, with `app.user_id` set, so row-level security
 * and grants apply exactly as they do there. The `DATABASE_URL` login is only the connection;
 * it is never relied on to see or write tenant rows (that only works for a superuser or a
 * migrator that owns the tables).
 *
 * Roles: users and agents `registry_service`, routines `platform_api_routines`, tasks
 * `runtime_service`, external events `event_log_owner`, reads `platform_api_reader`, and
 * `scheduler_service` for the scheduler under test (trigger reads and clean-up).
 * `event_ingestion_writer` may only append trust-user `message.received` rows (0112), so the
 * untrusted external events the routine suites need are seeded as the event log's owner.
 */
import { createPool, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { decodeTime, monotonicFactory, ulid } from 'ulid';

/** One pool per service role, each running `SET ROLE <role>` on connect. */
export interface Seed {
  registry: pg.Pool;
  runtime: pg.Pool;
  /** `event_log_owner`: only for seeding untrusted external events, which no service role may. */
  eventOwner: pg.Pool;
  /** `platform_api_routines`: the pool the API serves routines from. */
  routines: pg.Pool;
  reader: pg.Pool;
  scheduler: pg.Pool;
  /** `registry_owner`: only for retiring an agent, which no service role may do. */
  registryOwner: pg.Pool;
  /** `platform_api_erasure`: files and cancels an erasure request, as Platform API does (0310). */
  erasure: pg.Pool;
  /** Close every pool. */
  close(): Promise<void>;
}

/** What {@link insertRoutine} writes (defaults: an enabled `0 9 * * *` UTC schedule routine). */
export interface RoutineSeed {
  userId: string;
  agentId: string;
  kind?: 'schedule' | 'event';
  cron?: string | null;
  timezone?: string;
  eventFilter?: unknown;
  prompt?: string;
  /** `prompt_author`: `user` (default) or `agent:<id>`, who wrote the prompt (0071). */
  promptAuthor?: string;
  enabled?: boolean;
  name?: string;
  /** `ends_at`: when the routine stops firing (default NULL: never). */
  endsAt?: Date | null;
}

function rolePool(url: string, role: string): pg.Pool {
  const pool = createPool(url);
  pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
}

/**
 * Open the service-role pools.
 * @param url - a migrated Postgres connection string.
 * @returns the pools.
 */
export function createSeed(url: string): Seed {
  const pools = {
    registry: rolePool(url, 'registry_service'),
    runtime: rolePool(url, 'runtime_service'),
    eventOwner: rolePool(url, 'event_log_owner'),
    routines: rolePool(url, 'platform_api_routines'),
    reader: rolePool(url, 'platform_api_reader'),
    scheduler: rolePool(url, 'scheduler_service'),
    registryOwner: rolePool(url, 'registry_owner'),
    erasure: rolePool(url, 'platform_api_erasure'),
  };
  return {
    ...pools,
    close: async () => void (await Promise.all(Object.values(pools).map((p) => p.end()))),
  };
}

/**
 * Run one statement as the pool's role under a tenant (transaction-local `app.user_id`).
 * @param pool - a service-role pool.
 * @param userId - the tenant ULID.
 * @param sql - statement.
 * @param params - bind parameters.
 * @returns the query result.
 */
export function execAs<T extends pg.QueryResultRow = pg.QueryResultRow>(
  pool: pg.Pool,
  userId: string,
  sql: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<T>> {
  return withUserContext(pool, userId, (c) => c.query<T>(sql, params));
}

/**
 * Register a user (once) and one of its agents, as the registry does. A routine's tenant policy
 * only accepts an agent that exists and belongs to the user.
 * @param seed - the pools.
 * @param userId - owner.
 * @param agentId - agent to register (fresh ULID by default).
 * @returns the agent id.
 */
export async function registerAgent(
  seed: Seed,
  userId: string,
  agentId: string = ulid(),
): Promise<string> {
  await withUserContext(seed.registry, userId, async (c) => {
    await c.query(
      'INSERT INTO registry."user" (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [userId, userId],
    );
    await c.query(
      `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')
       ON CONFLICT DO NOTHING`,
      [agentId, userId],
    );
  });
  return agentId;
}

/**
 * Delete an agent (as `registry_owner`, under its tenant): the registry's own retirement path,
 * which leaves the agent's routines orphaned.
 * @param seed - the pools.
 * @param userId - owner of the agent.
 * @param agentId - agent to remove.
 */
export async function deleteAgent(seed: Seed, userId: string, agentId: string): Promise<void> {
  await execAs(seed.registryOwner, userId, 'DELETE FROM registry.agent WHERE id = $1', [agentId]);
}

function routineValues(id: string, r: RoutineSeed): unknown[] {
  const kind = r.kind ?? 'schedule';
  const cron = r.cron === undefined ? '0 9 * * *' : r.cron;
  const filter = JSON.stringify(r.eventFilter ?? { type: 'ext.ping' });
  const ids = [id, r.userId, r.agentId, r.name ?? 'r', kind];
  const when = [kind === 'schedule' ? cron : null, r.timezone ?? 'UTC'];
  const rest = [r.prompt ?? 'run the routine', r.enabled ?? true, r.endsAt ?? null];
  return [...ids, ...when, kind === 'event' ? filter : null, ...rest, r.promptAuthor ?? 'user'];
}

/**
 * Insert a routine as `platform_api_routines`, registering its agent first.
 * @param seed - the pools.
 * @param r - routine to insert.
 * @returns the routine id.
 */
export async function insertRoutine(seed: Seed, r: RoutineSeed): Promise<string> {
  const id = ulid();
  await registerAgent(seed, r.userId, r.agentId);
  await execAs(
    seed.routines,
    r.userId,
    `INSERT INTO scheduling.routine
       (id, user_id, agent_id, name, kind, cron, timezone, event_filter, prompt, enabled, ends_at,
        prompt_author)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    routineValues(id, r),
  );
  return id;
}

/**
 * Insert finished routine tasks (as `runtime_service`) whose ULID time is each age (ms) before `at`.
 * @param seed - the pools.
 * @param userId - tenant.
 * @param routineId - routine the runs belong to.
 * @param at - reference time.
 * @param ages - age of each run in ms.
 */
export async function insertRuns(
  seed: Seed,
  userId: string,
  routineId: string,
  at: Date,
  ages: number[],
): Promise<void> {
  for (const age of ages) {
    await execAs(
      seed.runtime,
      userId,
      `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, status, routine_id)
       VALUES ($1, $2, $3, 'normal', 0, 'done', $4)`,
      [ulid(at.getTime() - age), ulid(), userId, routineId],
    );
  }
}

/**
 * Set the status of a tenant's tasks (as `runtime_service`, the only role that updates them).
 * @param seed - the pools.
 * @param userId - tenant.
 * @param status - new status.
 * @param by - which tasks: one id, one routine's tasks, or all of the tenant's.
 */
export async function setTaskStatus(
  seed: Seed,
  userId: string,
  status: 'queued' | 'running' | 'done',
  by: { id?: string | undefined; routineId?: string } = {},
): Promise<void> {
  const params: unknown[] = [status, userId];
  let where = 'user_id = $2';
  if (by.id !== undefined) where += ` AND id = $${String(params.push(by.id))}`;
  if (by.routineId !== undefined)
    where += ` AND routine_id = $${String(params.push(by.routineId))}`;
  await execAs(seed.runtime, userId, `UPDATE runtime.task SET status = $1 WHERE ${where}`, params);
}

/**
 * Set a user's account status, as the registry does (user row as `registry_service`, the
 * owner-only `registry.account_status` row as `registry_owner`).
 * @param seed - the pools.
 * @param userId - tenant.
 * @param status - new account status.
 */
export async function setAccountStatus(
  seed: Seed,
  userId: string,
  status: 'pending' | 'approved' | 'rejected' | 'suspended',
): Promise<void> {
  await execAs(
    seed.registry,
    userId,
    'INSERT INTO registry."user" (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [userId, userId],
  );
  await execAs(
    seed.registryOwner,
    userId,
    `INSERT INTO registry.account_status (user_id, status) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET status = EXCLUDED.status`,
    [userId, status],
  );
}

/**
 * Put the user's account under an erasure request, as Platform API does (0310): one open request
 * (pending or running), or a cancelled one. The role cannot delete, so rows stay (the ids are
 * fresh per test).
 * @param seed - the pools.
 * @param userId - the account.
 * @param state - `pending`/`running` (open, blocks the account, 0313) or `cancelled` (lifts it).
 * @returns the request id.
 */
export async function setErasureRequest(
  seed: Seed,
  userId: string,
  state: 'pending' | 'running' | 'cancelled',
): Promise<string> {
  const id = ulid();
  await execAs(
    seed.erasure,
    userId,
    'INSERT INTO registry.erasure_request (id, user_id, reauth_at) VALUES ($1, $2, now())',
    [id, userId],
  );
  if (state !== 'pending') await updateErasureRequest(seed, userId, id, state);
  return id;
}

/**
 * Move a request to another state. The API role (`platform_api_erasure`) can only cancel a
 * pending request, as Platform API does (state and cancelled_at only); 0312 rejects anything
 * else for it, so every other move (pending to running, running to cancelled) is made as the
 * table owner, standing in for the erasure worker.
 * @param seed - the pools.
 * @param userId - the account.
 * @param id - the request.
 * @param state - the new state.
 * @param from - the state the request is in now (default `pending`).
 */
export async function updateErasureRequest(
  seed: Seed,
  userId: string,
  id: string,
  state: 'running' | 'cancelled',
  from: 'pending' | 'running' = 'pending',
): Promise<void> {
  await execAs(
    state === 'cancelled' && from === 'pending' ? seed.erasure : seed.registryOwner,
    userId,
    `UPDATE registry.erasure_request
        SET state = $3, cancelled_at = CASE WHEN $3 = 'cancelled' THEN now() END
      WHERE id = $1 AND user_id = $2`,
    [id, userId, state],
  );
}

/**
 * A strictly increasing id source for the events and cursors a test writes, positioned after
 * every event already in the database. Event ids are append-only and shared by every suite, and
 * another suite may have left one stamped in the future (a random ULID); the drain's cursor
 * would jump to it and then never see the test's own, earlier-stamped events.
 * @param scheduler - the `scheduler_service` pool. Without a tenant context it reads only
 * `trigger.fired` and non-internal event types (migration 0110), which covers every event the
 * drain consumes and the external events tests insert; the max id is taken over that set.
 * @returns the id factory.
 */
export async function eventIds(scheduler: pg.Pool): Promise<() => string> {
  const res = await scheduler.query<{ id: string | null }>(
    'SELECT max(id) AS id FROM event_log.event',
  );
  const last = res.rows[0]?.id;
  const from = Math.max(Date.now(), last === null || last === undefined ? 0 : decodeTime(last) + 1);
  const next = monotonicFactory();
  return () => next(from);
}

/**
 * Insert an external, untrusted event (as `event_log_owner`; see the header).
 * @param seed - the pools.
 * @param userId - tenant.
 * @param type - event type.
 * @param payload - JSON payload.
 * @param source - event source.
 * @param id - event id (fresh ULID by default).
 * @returns the event id.
 */
export async function insertEvent(
  seed: Seed,
  userId: string,
  type: string,
  payload: unknown,
  source = 'web',
  id: string = ulid(),
): Promise<string> {
  await execAs(
    seed.eventOwner,
    userId,
    `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
     VALUES ($1, NULL, NULL, $2, $3, now(), $4, $5, 'untrusted')`,
    [id, type, JSON.stringify(payload), userId, source],
  );
  return id;
}

/**
 * Remove the tenants' routines, triggers and account status rows (the status as
 * `registry_owner`: a left-behind approved row would count against other suites' account cap).
 * Tasks, agents, users and events are append-only for every service role and stay behind (ULID
 * tenants).
 * @param seed - the pools.
 * @param userIds - tenants to clean.
 */
export async function purge(seed: Seed, userIds: string[]): Promise<void> {
  for (const userId of userIds) {
    await execAs(
      seed.registryOwner,
      userId,
      'DELETE FROM registry.account_status WHERE user_id = $1',
      [userId],
    );
    await execAs(seed.routines, userId, 'DELETE FROM scheduling.routine WHERE user_id = $1', [
      userId,
    ]);
    await execAs(seed.scheduler, userId, 'DELETE FROM scheduling."trigger" WHERE user_id = $1', [
      userId,
    ]);
  }
}
