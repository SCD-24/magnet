/**
 * Routines API end to end over real Postgres RLS: CRUD round trip, timezone-aware next fire
 * time, optimistic concurrency, the per-user limit and cross-user isolation.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it. It runs in
 * the DB CI job.
 */
import { withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scheduleBody, startRoutinesHarness } from './routines-harness.js';
import type { RoutinesHarness } from './routines-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const MAX_ROUTINES = 20;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_NO_CONTENT = 204;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const MISSING = '01J0000000000000000000ZZZZ';
const ROOMS_SQL = `INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $3, 'R'), ($2, $3, 'E')`;
const MEMBER_SQL = `INSERT INTO runtime.room_member (room_id, user_id, agent_id)
  VALUES ($1, $2, $3)`;

interface RunJson {
  task_id: string | null;
  status: string | null;
  started_at: string;
  finished_at: string | null;
  skipped: boolean;
  reason: string | null;
  thread_id: string | null;
}

interface RunsPage {
  runs: RunJson[];
  nextAfter: string | null;
}

const BASE_TIME = Date.UTC(2025, 0, 1);
const STEP_MS = 60_000;

interface RoutineJson {
  id: string;
  agent_id: string;
  name: string;
  cron: string | null;
  timezone: string;
  enabled: boolean;
  version: number;
  next_fire_at: string | null;
  delivery: string;
  delivery_room_id: string | null;
}

/** Local wall-clock hour and minute of an instant in a timezone. */
function localTime(iso: string, timeZone: string): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { hour: get('hour'), minute: get('minute') };
}

describe.skipIf(databaseUrl === undefined)('routines API (requires DATABASE_URL)', () => {
  let h: RoutinesHarness;

  beforeAll(async () => {
    h = await startRoutinesHarness(databaseUrl ?? '');
  });
  afterAll(async () => {
    await h.close();
  });

  const create = async (over: Record<string, unknown> = {}): Promise<RoutineJson> => {
    const res = await h.call('POST', `/v1/agents/${h.agentA}/routines`, 'a', scheduleBody(over));
    expect(res.status).toBe(HTTP_CREATED);
    return (await res.json()) as RoutineJson;
  };

  it('round-trips create, list, update and delete', async () => {
    const created = await create();
    expect(created).toMatchObject({
      agent_id: h.agentA,
      name: 'Morning digest',
      cron: '0 9 * * *',
      timezone: 'Europe/Berlin',
      enabled: true,
    });
    const listed = await h.call('GET', `/v1/agents/${h.agentA}/routines`, 'a');
    const body = (await listed.json()) as { routines: RoutineJson[]; nextAfter: string | null };
    expect(body.routines.map((r) => r.id)).toContain(created.id);
    expect(body.nextAfter).toBeNull();

    const patched = await h.call('PATCH', `/v1/routines/${created.id}`, 'a', {
      name: 'Evening digest',
      cron: '30 18 * * *',
      timezone: 'UTC',
    });
    expect(patched.status).toBe(HTTP_OK);
    const updated = (await patched.json()) as RoutineJson;
    expect(updated).toMatchObject({ name: 'Evening digest', cron: '30 18 * * *', timezone: 'UTC' });
    expect(updated.version).not.toBe(created.version);
    expect(localTime(updated.next_fire_at ?? '', 'UTC')).toEqual({ hour: 18, minute: 30 });

    const disabled = await h.call('PATCH', `/v1/routines/${created.id}`, 'a', { enabled: false });
    expect(((await disabled.json()) as RoutineJson).next_fire_at).toBeNull();

    expect((await h.call('DELETE', `/v1/routines/${created.id}`, 'a')).status).toBe(
      HTTP_NO_CONTENT,
    );
    expect((await h.call('DELETE', `/v1/routines/${created.id}`, 'a')).status).toBe(HTTP_NOT_FOUND);
  });

  it("sets room delivery only for the user's room with the agent in it", async () => {
    const [room, empty] = [ulid(), ulid()];
    await withUserContext(h.admin, h.userA, async (c) => {
      await c.query(ROOMS_SQL, [room, empty, h.userA]);
      await c.query(MEMBER_SQL, [room, h.userA, h.agentA]);
    });
    const chat = await create();
    expect(chat).toMatchObject({ delivery: 'chat', delivery_room_id: null });
    const toRoom = { delivery: 'room', delivery_room_id: room };
    expect(await create(toRoom)).toMatchObject(toRoom);
    const notMember = { delivery: 'room', delivery_room_id: empty };
    const patch = (body: unknown) => h.call('PATCH', `/v1/routines/${chat.id}`, 'a', body);
    const post = h.call('POST', `/v1/agents/${h.agentA}/routines`, 'a', scheduleBody(notMember));
    for (const res of [await post, await patch(notMember)]) {
      expect(res.status).toBe(HTTP_BAD_REQUEST);
      const { fields } = (await res.json()) as { fields: Record<string, string[]> };
      expect(Object.keys(fields)).toEqual(['delivery_room_id']);
    }
    expect(await (await patch(toRoom)).json()).toMatchObject(toRoom);
    const runs = { delivery: 'runs', delivery_room_id: null };
    expect(await (await patch({ delivery: 'runs' })).json()).toMatchObject(runs);
  });

  it('records the user as prompt author only when a PATCH carries a prompt', async () => {
    const created = await create();
    const author = (): Promise<string> =>
      withUserContext(h.admin, h.userA, async (c) => {
        const r = await c.query<{ prompt_author: string }>(
          'SELECT prompt_author FROM scheduling.routine WHERE id = $1',
          [created.id],
        );
        return r.rows[0]?.prompt_author ?? '';
      });
    expect(await author()).toBe('user');
    const agentAuthor = `agent:${h.agentA}`;
    await withUserContext(h.admin, h.userA, (c) =>
      c.query('UPDATE scheduling.routine SET prompt_author = $2 WHERE id = $1', [
        created.id,
        agentAuthor,
      ]),
    );
    await h.call('PATCH', `/v1/routines/${created.id}`, 'a', { name: 'Renamed' });
    expect(await author()).toBe(agentAuthor);
    await h.call('PATCH', `/v1/routines/${created.id}`, 'a', { prompt: 'New prompt' });
    expect(await author()).toBe('user');
  });

  it('computes next_fire_at in the routine timezone (DST aware)', async () => {
    const berlin = await create({ name: 'berlin' });
    const utc = await create({ name: 'utc', timezone: 'UTC' });
    expect(localTime(berlin.next_fire_at ?? '', 'Europe/Berlin')).toEqual({ hour: 9, minute: 0 });
    expect(localTime(utc.next_fire_at ?? '', 'UTC')).toEqual({ hour: 9, minute: 0 });
    // Winter UTC+1 / summer UTC+2: the UTC hour tracks the zone's current offset.
    const utcHour = localTime(berlin.next_fire_at ?? '', 'UTC').hour;
    expect([7, 8]).toContain(utcHour);
  });

  it('pages the list newest first with nextAfter', async () => {
    const first = await create({ name: 'p1' });
    const second = await create({ name: 'p2' });
    const page = await h.call('GET', `/v1/agents/${h.agentA}/routines?limit=1`, 'a');
    const one = (await page.json()) as { routines: RoutineJson[]; nextAfter: string | null };
    expect(one.routines.map((r) => r.id)).toEqual([second.id]);
    expect(one.nextAfter).toBe(second.id);
    const next = await h.call(
      'GET',
      `/v1/agents/${h.agentA}/routines?limit=1&after=${second.id}`,
      'a',
    );
    const two = (await next.json()) as { routines: RoutineJson[] };
    expect(two.routines.map((r) => r.id)).toEqual([first.id]);
  });

  it('refuses a stale expected_version with 409 version_conflict', async () => {
    const created = await create({ name: 'versioned' });
    const ok = await h.call('PATCH', `/v1/routines/${created.id}`, 'a', {
      name: 'v2',
      expected_version: created.version,
    });
    expect(ok.status).toBe(HTTP_OK);
    const stale = await h.call('PATCH', `/v1/routines/${created.id}`, 'a', {
      name: 'v3',
      expected_version: created.version,
    });
    expect(stale.status).toBe(HTTP_CONFLICT);
    const body = (await stale.json()) as { code: string; routine: RoutineJson };
    expect(body.code).toBe('version_conflict');
    expect(body.routine.name).toBe('v2');
  });

  it('answers 404 for a missing routine and for a missing agent', async () => {
    expect((await h.call('PATCH', `/v1/routines/${MISSING}`, 'a', { name: 'x' })).status).toBe(
      HTTP_NOT_FOUND,
    );
    expect((await h.call('GET', `/v1/agents/${MISSING}/routines`, 'a')).status).toBe(
      HTTP_NOT_FOUND,
    );
  });

  it("hides A's agent and routines from B on every route", async () => {
    const mine = await create({ name: 'private' });
    const list = await h.call('GET', `/v1/agents/${h.agentA}/routines`, 'b');
    expect(list.status).toBe(HTTP_NOT_FOUND);
    const post = await h.call('POST', `/v1/agents/${h.agentA}/routines`, 'b', scheduleBody());
    expect(post.status).toBe(HTTP_NOT_FOUND);
    const patch = await h.call('PATCH', `/v1/routines/${mine.id}`, 'b', { name: 'stolen' });
    expect(patch.status).toBe(HTTP_NOT_FOUND);
    expect((await h.call('DELETE', `/v1/routines/${mine.id}`, 'b')).status).toBe(HTTP_NOT_FOUND);
    const own = await h.call('GET', `/v1/agents/${h.agentB}/routines`, 'b');
    expect(((await own.json()) as { routines: unknown[] }).routines).toEqual([]);
    const after = await h.call('GET', `/v1/agents/${h.agentA}/routines`, 'a');
    const rows = ((await after.json()) as { routines: RoutineJson[] }).routines;
    expect(rows.find((r) => r.id === mine.id)?.name).toBe('private');
  });

  /** Seed one routine task (and, when given, its end event) at minute `minute`. */
  async function seedTask(
    routineId: string,
    minute: number,
    status: string,
    end?: 'task.completed' | 'task.failed',
  ): Promise<{ taskId: string; threadId: string }> {
    const startMs = BASE_TIME + minute * STEP_MS;
    const taskId = ulid(startMs);
    const threadId = ulid(startMs);
    const insertTask = `INSERT INTO runtime.task
      (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
       source_event_id, requested_by, routine_id)
      VALUES ($1, $2, 'g', $3, $4, $5, 'normal', 0, $6, 'scheduler', $7)`;
    const insertEvent = `INSERT INTO event_log.event
      (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'task-scheduler', 'system')`;
    const payload = JSON.stringify({ taskId, threadId });
    await withUserContext(h.admin, h.userA, async (c) => {
      const params = [taskId, h.agentA, status, `wf-${taskId}`, h.userA, ulid(startMs), routineId];
      await c.query(insertTask, params);
      const created = [ulid(startMs), h.agentA, taskId, 'task.created', payload];
      await c.query(insertEvent, [...created, new Date(startMs), h.userA]);
      if (end === undefined) return;
      const done = [ulid(startMs + 1), h.agentA, taskId, end, payload];
      await c.query(insertEvent, [...done, new Date(startMs + STEP_MS / 2), h.userA]);
    });
    return { taskId, threadId };
  }

  /** Seed a routine.run.skipped event at minute `minute`; returns its id. */
  async function seedSkipped(routineId: string, minute: number, reason: string): Promise<string> {
    const startMs = BASE_TIME + minute * STEP_MS;
    const id = ulid(startMs);
    const sql = `INSERT INTO event_log.event
      (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
      VALUES ($1, $2, NULL, 'routine.run.skipped', $3, $4, $5, 'task-scheduler', 'system')`;
    const payload = JSON.stringify({ routineId, reason });
    await withUserContext(h.admin, h.userA, (c) =>
      c.query(sql, [id, h.agentA, payload, new Date(startMs), h.userA]),
    );
    return id;
  }

  const runsOf = async (routineId: string, query = ''): Promise<RunsPage> => {
    const res = await h.call('GET', `/v1/routines/${routineId}/runs${query}`, 'a');
    expect(res.status).toBe(HTTP_OK);
    return (await res.json()) as RunsPage;
  };

  it('lists successful, failed and running runs newest first', async () => {
    const routine = await create({ name: 'runs' });
    const other = await create({ name: 'other runs' });
    const done = await seedTask(routine.id, 1, 'done', 'task.completed');
    const failed = await seedTask(routine.id, 2, 'failed', 'task.failed');
    const running = await seedTask(routine.id, 3, 'running');
    await seedTask(other.id, 2, 'done', 'task.completed');

    const page = await runsOf(routine.id);
    expect(page.nextAfter).toBeNull();
    expect(page.runs.map((r) => r.task_id)).toEqual([running.taskId, failed.taskId, done.taskId]);
    expect(page.runs[2]).toEqual({
      task_id: done.taskId,
      status: 'done',
      started_at: new Date(BASE_TIME + STEP_MS).toISOString(),
      finished_at: new Date(BASE_TIME + STEP_MS + STEP_MS / 2).toISOString(),
      skipped: false,
      reason: null,
      thread_id: done.threadId,
    });
    expect(page.runs[1]).toMatchObject({ status: 'failed', skipped: false });
    expect(page.runs[1]?.finished_at).not.toBeNull();
    expect(page.runs[0]).toMatchObject({ status: 'running', finished_at: null, skipped: false });
    expect(page.runs[0]?.thread_id).toBe(running.threadId);
  });

  it('merges skipped runs with their reason', async () => {
    const routine = await create({ name: 'skips' });
    const done = await seedTask(routine.id, 10, 'done', 'task.completed');
    await seedSkipped(routine.id, 11, 'overlap');
    await seedSkipped(routine.id, 12, 'cap_routine');
    const page = await runsOf(routine.id);
    expect(page.runs.map((r) => [r.skipped, r.reason])).toEqual([
      [true, 'cap_routine'],
      [true, 'overlap'],
      [false, null],
    ]);
    const skippedAt = new Date(BASE_TIME + 12 * STEP_MS).toISOString();
    expect(page.runs[0]).toEqual({
      task_id: null,
      status: 'skipped',
      started_at: skippedAt,
      finished_at: skippedAt,
      skipped: true,
      reason: 'cap_routine',
      thread_id: null,
    });
    expect(page.runs[2]?.task_id).toBe(done.taskId);
  });

  it('falls back to the task id time when a task has no task.created event', async () => {
    const routine = await create({ name: 'bare' });
    const startMs = BASE_TIME + 20 * STEP_MS;
    const taskId = ulid(startMs);
    const sql = `INSERT INTO runtime.task
      (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, routine_id)
      VALUES ($1, $2, 'g', 'queued', $3, $4, 'normal', 0, $5)`;
    await withUserContext(h.admin, h.userA, (c) =>
      c.query(sql, [taskId, h.agentA, `wf-${taskId}`, h.userA, routine.id]),
    );
    const page = await runsOf(routine.id);
    expect(page.runs).toEqual([
      {
        task_id: taskId,
        status: 'queued',
        started_at: new Date(startMs).toISOString(),
        finished_at: null,
        skipped: false,
        reason: null,
        thread_id: null,
      },
    ]);
  });

  it('pages runs with limit and after across tasks and skips', async () => {
    const routine = await create({ name: 'paged' });
    const first = await seedTask(routine.id, 30, 'done', 'task.completed');
    const skip = await seedSkipped(routine.id, 31, 'overlap');
    const third = await seedTask(routine.id, 32, 'done', 'task.completed');

    const one = await runsOf(routine.id, '?limit=2');
    expect(one.runs.map((r) => r.task_id)).toEqual([third.taskId, null]);
    expect(one.nextAfter).toBe(skip);
    const two = await runsOf(routine.id, `?limit=2&after=${skip}`);
    expect(two.runs.map((r) => r.task_id)).toEqual([first.taskId]);
    expect(two.nextAfter).toBeNull();
    const empty = await runsOf(routine.id, `?after=${first.taskId}`);
    expect(empty).toEqual({ runs: [], nextAfter: null });
  });

  it('answers 404 for runs of a missing routine and of another user', async () => {
    const mine = await create({ name: 'private runs' });
    await seedTask(mine.id, 40, 'done', 'task.completed');
    await seedSkipped(mine.id, 41, 'overlap');
    const stolen = await h.call('GET', `/v1/routines/${mine.id}/runs`, 'b');
    expect(stolen.status).toBe(HTTP_NOT_FOUND);
    expect(((await stolen.json()) as { code: string }).code).toBe('not_found');
    const missing = await h.call('GET', `/v1/routines/${MISSING}/runs`, 'a');
    expect(missing.status).toBe(HTTP_NOT_FOUND);
  });

  it('rejects the 21st routine of a user with 409 routine_limit', async () => {
    const path = `/v1/agents/${h.agentB}/routines`;
    for (let i = 0; i < MAX_ROUTINES; i += 1) {
      const res = await h.call('POST', path, 'b', scheduleBody({ name: `r${String(i)}` }));
      expect(res.status).toBe(HTTP_CREATED);
    }
    const over = await h.call('POST', path, 'b', scheduleBody());
    expect(over.status).toBe(HTTP_CONFLICT);
    expect(((await over.json()) as { code: string }).code).toBe('routine_limit');
  });
});
