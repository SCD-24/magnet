import { withUserContext } from '@magnet/db';
import { questionAskedPayloadSchema } from '@magnet/runtime-contracts';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import {
  askQuestion,
  QUESTION_NOT_AVAILABLE_TEXT,
  QUESTION_OPEN_LIMIT_TEXT,
  QUESTION_TTL_DEFAULT_MINUTES,
} from './ask.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const ROOM_SQL =
  'INSERT INTO runtime.room (id, user_id, title, archived_at) VALUES ($1, $2, $3, $4)';
const MEMBER_SQL =
  'INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)';
const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, source_event_id, status, requested_by)
  VALUES ($1, $2, $3, 'normal', 0, $4, $5, 'user')`;
/** A task another agent started: by a message wake (requested_by agent:<id>) or as a delegate (with a parent). */
const WOKEN_TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth, source_event_id, status, requested_by, parent_task_id)
  VALUES ($1, $2, $3, 'normal', 0, $4, 'running', $5, $6)`;
const EVENTS_SQL = `SELECT id, agent_id, task_id, source, trust, payload FROM event_log.event
  WHERE type = 'question.asked' AND user_id = $1 ORDER BY id`;
const CLOSE_SQL = `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, now(), $6, 'platform-api', 'user')`;
/** A fixed clock in the past: questions asked at it are already expired for the database's now(). */
const NOW = Date.UTC(2026, 0, 1);
const MINUTE_MS = 60_000;
const OPTIONS = [
  { id: 'yes', label: 'Yes' },
  { id: 'no', label: 'No', description: 'Not now' },
];
const INPUT = { question: 'Deploy now?', options: OPTIONS };

describe.skipIf(dbUrl === '')('agent option question writer (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  // The worker's own role, as the deployed service connects: nothing but agent_worker_writer is set;
  // the writer switches to the rooms role and back like the rooms tool does.
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  afterAll(async () => {
    await Promise.all([worker.end(), admin.end()]);
  });

  /** A fresh tenant with agents `a` and `b` and a running task of `a`. */
  async function seed(status = 'running') {
    const [userId, a, b, taskId, thread] = [ulid(), ulid(), ulid(), ulid(), ulid()] as const;
    const inTenant = <T>(fn: (c: pg.PoolClient) => Promise<T>) =>
      withUserContext(admin, userId, fn);
    await inTenant(async (c) => {
      await c.query(USER_SQL, [userId, `q-${userId}`]);
      await c.query(AGENT_SQL, [a, userId]);
      await c.query(AGENT_SQL, [b, userId]);
      await c.query(TASK_SQL, [taskId, a, userId, ulid(), status]);
    });
    const room = async (members: string[], archived: Date | null = null) => {
      const id = ulid();
      await inTenant(async (c) => {
        await c.query(ROOM_SQL, [id, userId, 'R', archived]);
        for (const m of members) await c.query(MEMBER_SQL, [id, userId, m]);
      });
      return id;
    };
    const scope = (over: Partial<Record<string, string>> = {}) => ({
      ...{ userId, agentId: a, taskId, threadId: thread, requestId: ulid() },
      ...over,
    });
    const ask = (s: ReturnType<typeof scope>, input: Record<string, unknown> = INPUT, at = NOW) =>
      askQuestion({ pool: worker, now: () => at }, s, input);
    const events = () =>
      inTenant(async (c) => (await c.query<{ payload: unknown }>(EVENTS_SQL, [userId])).rows);
    /** Ask at the real clock, so the question is open for the database's now(). */
    const askNow = (s: ReturnType<typeof scope>) => ask(s, INPUT, Date.now());
    /** Append question.answered or question.expired of a question, as Platform API does. */
    const close = (type: 'question.answered' | 'question.expired', id: string) =>
      inTenant(async (c) => {
        const payload =
          type === 'question.answered'
            ? { id, threadId: thread, agentId: a, taskId, optionIds: ['yes'] }
            : { id, threadId: thread };
        await c.query(CLOSE_SQL, [ulid(), a, taskId, type, payload, userId]);
      });
    return { userId, a, b, taskId, thread, room, scope, ask, askNow, close, events, inTenant };
  }

  it('stores one untrusted question.asked the answer route can parse, ids from the scope', async () => {
    const s = await seed();
    const scope = s.scope();
    const res = await s.ask(scope, {
      ...INPUT,
      ...{ multiple: true, ttl_minutes: 30 },
      ...{ id: 'model', threadId: 'model', agentId: 'model', user_id: 'model' },
    });
    const expiresAt = new Date(NOW + 30 * MINUTE_MS).toISOString();
    expect(res).toEqual({
      ok: true,
      result: { question_id: scope.requestId, expires_at: expiresAt, duplicate: false },
    });
    const [row, ...rest] = await s.events();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      ...{ id: expect.any(String), agent_id: s.a, task_id: s.taskId },
      ...{ source: 'agent-worker', trust: 'untrusted' },
    });
    expect(questionAskedPayloadSchema.parse(row?.payload)).toEqual({
      ...{ id: scope.requestId, threadId: s.thread, agentId: s.a, taskId: s.taskId },
      ...{ question: 'Deploy now?', options: OPTIONS, multiple: true, expiresAt },
    });
  });

  it('defaults the expiry to one day', async () => {
    const s = await seed();
    const res = await s.ask(s.scope());
    const day = new Date(NOW + QUESTION_TTL_DEFAULT_MINUTES * MINUTE_MS).toISOString();
    expect(res).toMatchObject({ ok: true, result: { expires_at: day } });
  });

  it('asks once per request id: a retry writes nothing and keeps the first expiry', async () => {
    const s = await seed();
    const scope = s.scope();
    const first = await s.ask(scope, INPUT, NOW);
    const again = await s.ask(scope, INPUT, NOW + MINUTE_MS);
    expect(first).toMatchObject({ ok: true, result: { duplicate: false } });
    const expiresAt = first.ok ? first.result.expires_at : undefined;
    expect(expiresAt).toEqual(expect.any(String));
    expect(again).toEqual({
      ok: true,
      result: { question_id: scope.requestId, duplicate: true, expires_at: expiresAt },
    });
    expect(await s.events()).toHaveLength(1);
    const other = await s.ask(s.scope());
    expect(other).toMatchObject({ ok: true, result: { duplicate: false } });
    expect(await s.events()).toHaveLength(2);
  });

  it('refuses an invalid payload and writes nothing', async () => {
    const s = await seed();
    const res = await s.ask(s.scope(), { question: 'Q?', options: [] });
    expect(res).toMatchObject({ ok: false, text: expect.stringMatching(/^invalid: options/) });
    expect(await s.events()).toEqual([]);
  });

  it('asks in a room the agent is a member of, and refuses another agent, archived or foreign room', async () => {
    const s = await seed();
    const member = await s.room([s.a, s.b]);
    const notMember = await s.room([s.b]);
    const archived = await s.room([s.a], new Date());
    const foreign = ulid();
    const refused = { ok: false, text: QUESTION_NOT_AVAILABLE_TEXT };
    expect(await s.ask(s.scope({ threadId: member }))).toMatchObject({ ok: true });
    expect(await s.ask(s.scope({ threadId: notMember }))).toEqual(refused);
    expect(await s.ask(s.scope({ threadId: archived }))).toEqual(refused);
    // Not a room of this user: it is a chat thread id, which the step owns by construction.
    expect(await s.ask(s.scope({ threadId: foreign }))).toMatchObject({ ok: true });
    expect(await s.events()).toHaveLength(2);
  });

  it("cannot ask on another user's room, nor under another user's task", async () => {
    const mine = await seed();
    const theirs = await seed();
    const theirRoom = await theirs.room([theirs.a]);
    // A room of another tenant is invisible under this user's row-level security, so it reads as a
    // chat thread of this user: the event lands under this user and no one else can read or answer it.
    const res = await mine.ask(mine.scope({ threadId: theirRoom }));
    expect(res).toMatchObject({ ok: true });
    expect(await theirs.events()).toEqual([]);
    expect(await mine.events()).toHaveLength(1);
    // Their task id is not visible to this user: nothing is asked.
    const stolen = await mine.ask(mine.scope({ taskId: theirs.taskId }));
    expect(stolen).toEqual({ ok: false, text: QUESTION_NOT_AVAILABLE_TEXT });
    expect(await theirs.events()).toEqual([]);
  });

  it("refuses a task of another agent of the same user, and asks under the task's own agent", async () => {
    const s = await seed();
    // Agent b is the user's too, but the running task is a's.
    const other = await s.ask(s.scope({ agentId: s.b }));
    expect(other).toEqual({ ok: false, text: QUESTION_NOT_AVAILABLE_TEXT });
    expect(await s.events()).toEqual([]);
    expect(await s.ask(s.scope())).toMatchObject({ ok: true });
    expect(await s.events()).toHaveLength(1);
  });

  it('refuses a chat-thread question of a task an agent started, which the user cannot open (#958 L2)', async () => {
    const s = await seed();
    const woken = ulid();
    const child = ulid();
    await s.inTenant(async (c) => {
      await c.query(WOKEN_TASK_SQL, [woken, s.a, s.userId, ulid(), `agent:`, null]);
      await c.query(WOKEN_TASK_SQL, [child, s.a, s.userId, ulid(), 'user', s.taskId]);
    });
    const refused = { ok: false, text: QUESTION_NOT_AVAILABLE_TEXT };
    // The message id is the task's thread: nothing in the web app opens it.
    expect(await s.ask(s.scope({ taskId: woken, threadId: ulid() }))).toEqual(refused);
    expect(await s.ask(s.scope({ taskId: child }))).toEqual(refused);
    expect(await s.events()).toEqual([]);
    // The same woken task may still ask in a room it is a member of: the user sees the room.
    const room = await s.room([s.a]);
    expect(await s.ask(s.scope({ taskId: woken, threadId: room }))).toMatchObject({ ok: true });
    expect(await s.events()).toHaveLength(1);
  });

  it('refuses a task that ended or does not exist', async () => {
    for (const status of ['done', 'failed', 'cancelled']) {
      const s = await seed(status);
      expect(await s.ask(s.scope())).toEqual({ ok: false, text: QUESTION_NOT_AVAILABLE_TEXT });
      expect(await s.events()).toEqual([]);
    }
    const s = await seed();
    const none = await s.ask(s.scope({ taskId: ulid() }));
    expect(none).toEqual({ ok: false, text: QUESTION_NOT_AVAILABLE_TEXT });
  });

  describe('one open question per task', () => {
    const limited = { ok: false, text: QUESTION_OPEN_LIMIT_TEXT };

    it('refuses a second question while the first is open, and writes nothing', async () => {
      const s = await seed();
      expect(await s.askNow(s.scope())).toMatchObject({ ok: true, result: { duplicate: false } });
      expect(await s.askNow(s.scope())).toEqual(limited);
      // Another thread of the same task is capped too: the cap is per task.
      expect(await s.askNow(s.scope({ threadId: ulid() }))).toEqual(limited);
      expect(await s.events()).toHaveLength(1);
    });

    it('answers a retry of the open question as a duplicate, not a refusal', async () => {
      const s = await seed();
      const scope = s.scope();
      const first = await s.askNow(scope);
      const again = await s.askNow(scope);
      const expiresAt = first.ok ? first.result.expires_at : undefined;
      expect(again).toEqual({
        ok: true,
        result: { question_id: scope.requestId, duplicate: true, expires_at: expiresAt },
      });
      expect(await s.events()).toHaveLength(1);
    });

    it('allows a new question once the open one is answered or expired by event', async () => {
      for (const type of ['question.answered', 'question.expired'] as const) {
        const s = await seed();
        const first = s.scope();
        await s.askNow(first);
        expect(await s.askNow(s.scope())).toEqual(limited);
        await s.close(type, first.requestId);
        expect(await s.askNow(s.scope())).toMatchObject({ ok: true, result: { duplicate: false } });
        expect(await s.events()).toHaveLength(2);
      }
    });

    it('allows a new question once the open one is past its expiry', async () => {
      const s = await seed();
      // Asked at a clock in the past: its expiresAt is before the database's now().
      await s.ask(s.scope(), { ...INPUT, ttl_minutes: 1 }, Date.now() - 2 * MINUTE_MS);
      expect(await s.askNow(s.scope())).toMatchObject({ ok: true, result: { duplicate: false } });
      expect(await s.events()).toHaveLength(2);
    });

    it("counts neither another task of the same user nor another user's questions", async () => {
      const s = await seed();
      await s.askNow(s.scope());
      const otherTask = ulid();
      await s.inTenant((c) => c.query(TASK_SQL, [otherTask, s.a, s.userId, ulid(), 'running']));
      expect(await s.askNow(s.scope({ taskId: otherTask }))).toMatchObject({ ok: true });
      expect(await s.events()).toHaveLength(2);
      // Another user's open question leaves this user's next task free to ask.
      const theirs = await seed();
      await theirs.askNow(theirs.scope());
      const third = ulid();
      await s.inTenant((c) => c.query(TASK_SQL, [third, s.a, s.userId, ulid(), 'running']));
      expect(await s.askNow(s.scope({ taskId: third }))).toMatchObject({ ok: true });
    });

    it("is tenant-scoped in the function: another user's open question on the task id counts 0", async () => {
      const mine = await seed();
      const theirs = await seed();
      await theirs.askNow(theirs.scope());
      const count = await mine.inTenant(async (c) => {
        await c.query('SET LOCAL ROLE agent_worker_writer');
        const sql = 'SELECT event_log.task_open_question_count($1, $2) AS n';
        return (await c.query<{ n: number }>(sql, [theirs.taskId, ulid()])).rows[0]?.n;
      });
      expect(count).toBe(0);
      const own = await theirs.inTenant(async (c) => {
        await c.query('SET LOCAL ROLE agent_worker_writer');
        const sql = 'SELECT event_log.task_open_question_count($1, $2) AS n';
        return (await c.query<{ n: number }>(sql, [theirs.taskId, ulid()])).rows[0]?.n;
      });
      expect(own).toBe(1);
    });
  });

  it('is the only way in: agent_worker_writer cannot insert a trusted or expired question', async () => {
    const s = await seed();
    const insert = (type: string, trust: string, source = 'agent-worker') =>
      s.inTenant(async (c) => {
        await c.query('SET LOCAL ROLE agent_worker_writer');
        const sql = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
          VALUES ($1, $2, $3, now(), $5, $4)`;
        return c.query(sql, [ulid(), s.userId, type, trust, source]);
      });
    await expect(insert('question.asked', 'untrusted', 'other-service')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(insert('question.asked', 'system')).rejects.toMatchObject({ code: '42501' });
    await expect(insert('question.asked', 'user')).rejects.toMatchObject({ code: '42501' });
    await expect(insert('question.expired', 'untrusted')).rejects.toMatchObject({ code: '42501' });
    await expect(insert('question.answered', 'untrusted')).rejects.toMatchObject({
      code: '42501',
    });
  });
});
