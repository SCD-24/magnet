import { createPool, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { decodeTime, monotonicFactory, ulid } from 'ulid';

export interface Seed {
  registry: pg.Pool;
  runtime: pg.Pool;
  eventOwner: pg.Pool;
  routines: pg.Pool;
  reader: pg.Pool;
  scheduler: pg.Pool;
  registryOwner: pg.Pool;
  erasure: pg.Pool;
  close(): Promise<void>;
}

export interface RoutineSeed {
  userId: string;
  agentId: string;
  kind?: 'schedule' | 'event';
  cron?: string | null;
  timezone?: string;
  eventFilter?: unknown;
  prompt?: string;
  promptAuthor?: string;
  enabled?: boolean;
  name?: string;
  endsAt?: Date | null;
}

function rolePool(url: string, role: string): pg.Pool {
  const pool = createPool(url);
  pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
}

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

export function execAs<T extends pg.QueryResultRow = pg.QueryResultRow>(
  pool: pg.Pool,
  userId: string,
  sql: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<T>> {
  return withUserContext(pool, userId, (c) => c.query<T>(sql, params));
}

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

export async function eventIds(scheduler: pg.Pool): Promise<() => string> {
  const res = await scheduler.query<{ id: string | null }>(
    'SELECT max(id) AS id FROM event_log.event',
  );
  const last = res.rows[0]?.id;
  const from = Math.max(Date.now(), last === null || last === undefined ? 0 : decodeTime(last) + 1);
  const next = monotonicFactory();
  return () => next(from);
}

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
