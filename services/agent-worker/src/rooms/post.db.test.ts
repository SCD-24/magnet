import { create } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import { withUserContext } from '@magnet/db';
import type { AgentTool, RunAgentStepInput } from '@magnet/runtime-contracts';
import pg from 'pg';
import { decodeTime, ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { findAgentTurn, persist } from '../activities/step-events.js';
import { resumePending, runToolUses } from '../activities/tools.js';
import type { ToolContext, ToolUseBlock } from '../activities/tools.js';
import type { GuardClient, ProposeInput } from '../guard/client.js';
import { executeRooms, ROOMS_NOT_FOUND_TEXT, runRoomsCall } from './executor.js';
import type { RoomPage } from './page.js';
import { ROOMS_POST_SOLO_ONLY_TEXT } from './post.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const ROOM_SQL =
  'INSERT INTO runtime.room (id, user_id, title, archived_at) VALUES ($1, $2, $3, $4)';
const MEMBER_SQL =
  'INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)';
const EVENTS_SQL = `SELECT id, agent_id, task_id, source, trust, payload FROM event_log.event
  WHERE task_id = $1 AND type = 'agent.reply' ORDER BY id`;
const TURNS_SQL = `SELECT id, thread_id, agent_id, role, content, task_id
  FROM history.interaction_turn WHERE thread_id = $1 ORDER BY id`;
const CAP = 2;

const postTool: AgentTool = {
  modelName: 'rooms_post',
  toolRef: 'rooms@1:post',
  toolId: 'rooms',
  version: 1,
  action: 'post',
  description: 'd',
  inputSchema: {
    type: 'object',
    properties: { room_id: { type: 'string' }, text: { type: 'string', maxLength: 4000 } },
    required: ['room_id', 'text'],
  },
  destination: 'internal:rooms',
  credentialHandle: '',
};

interface Row {
  id: string;
  payload?: Record<string, unknown>;
  task_id?: string | null;
}

describe.skipIf(!process.env['DATABASE_URL'])('rooms post (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  const workerPool = () => {
    const pool = new pg.Pool({ connectionString: dbUrl });
    pool.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
    return pool;
  };
  const worker = workerPool();
  afterAll(async () => {
    await Promise.all([worker.end(), admin.end()]);
  });

  /** A fresh tenant with member agent `a`, agent `b`, a solo thread and task, and helpers. */
  async function seed() {
    const [userId, a, b, taskId, soloThread] = [ulid(), ulid(), ulid(), ulid(), ulid()] as const;
    const inTenant = <T>(fn: (c: pg.PoolClient) => Promise<T>) =>
      withUserContext(admin, userId, fn);
    await inTenant(async (c) => {
      await c.query(USER_SQL, [userId, `rp-${userId}`]);
      await c.query(AGENT_SQL, [a, userId]);
      await c.query(AGENT_SQL, [b, userId]);
    });
    const room = async (members: string[], archived: Date | null = null) => {
      const id = ulid();
      await inTenant(async (c) => {
        await c.query(ROOM_SQL, [id, userId, 'R', archived]);
        for (const m of members) await c.query(MEMBER_SQL, [id, userId, m]);
      });
      return id;
    };
    const rows = (sql: string, id: string) =>
      inTenant(async (c) => (await c.query<Row>(sql, [id])).rows);
    const scope = (
      over: Partial<{
        requestId: string;
        threadId: string;
        taint: string[];
        taintComplete: boolean;
        origin: { host: string; firstSeen: string; via: string }[];
      }> = {},
    ) => ({
      ...{ taskId, threadId: soloThread, requestId: ulid(), taint: [] as string[] },
      maxPerTask: CAP,
      ...over,
    });
    const post = (roomId: string, over?: Parameters<typeof scope>[0], pool = worker) =>
      executeRooms({
        ...{ pool, userId, agentId: a, action: 'post' },
        input: { room_id: roomId, text: 'hello @b' },
        post: scope(over),
      });
    const events = () => rows(EVENTS_SQL, taskId);
    const turns = (roomId: string) => rows(TURNS_SQL, roomId);
    return { userId, a, b, taskId, soloThread, inTenant, room, post, events, turns };
  }

  it('stores the round taint and origin on the event and on the turn', async () => {
    const s = await seed();
    const room = await s.room([s.a, s.b]);
    const origin = [
      { host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' },
    ];
    const res = await s.post(room, { taint: ['web'], origin, taintComplete: true });
    if (!res.ok) throw new Error(res.text);
    expect((await s.events())[0]?.payload).toMatchObject({ taint: ['web'], origin });
    const stored = await s.inTenant(
      async (c) =>
        (
          await c.query<Row>(
            'SELECT taint, origin, taint_complete FROM history.interaction_turn WHERE thread_id = $1',
            [room],
          )
        ).rows,
    );
    expect(stored).toEqual([{ taint: ['web'], origin, taint_complete: true }]);
  });

  it('writes a normal agent.reply and a turn without a task id, and the room shows the post', async () => {
    const s = await seed();
    const room = await s.room([s.a, s.b]);
    const res = await s.post(room, { taint: ['web'] });
    if (!res.ok) throw new Error(res.text);
    const { message_id: id } = res.result as { message_id: string };
    expect(await s.events()).toEqual([
      {
        ...{ id, agent_id: s.a, task_id: s.taskId, source: 'agent-worker', trust: 'untrusted' },
        payload: {
          ...{ taskId: s.taskId, threadId: room, agentId: s.a, text: 'hello @b' },
          ...{ via: 'room_post', taint: ['web'] },
        },
      },
    ]);
    expect(await s.turns(room)).toEqual([
      { id, thread_id: room, agent_id: s.a, role: 'agent', content: 'hello @b', task_id: null },
    ]);
    const read = await executeRooms({
      ...{ pool: worker, userId: s.userId, agentId: s.b, action: 'read' },
      input: { room_id: room },
    });
    if (!read.ok) throw new Error(read.text);
    expect((read.result as RoomPage).messages.map((m) => m.text)).toEqual(['hello @b']);
  });

  it('gives event ids the current time, so event cursors never skip a post', async () => {
    const s = await seed();
    const room = await s.room([s.a]);
    // The request id carries a far-future time; the event id must still take the current one.
    const before = Date.now();
    const res = await s.post(room, { requestId: '7ZZZZZZZZZ' + ulid().slice(10) });
    const after = Date.now();
    if (!res.ok) throw new Error(res.text);
    const { message_id: id } = res.result as { message_id: string };
    // Exact milliseconds, not a prefix: a prefix compare flips when a 1 s boundary falls in the call.
    expect(decodeTime(id)).toBeGreaterThanOrEqual(before);
    expect(decodeTime(id)).toBeLessThanOrEqual(after);
  });

  it('refuses a non-member, a missing, an archived and a malformed room alike and writes nothing', async () => {
    const s = await seed();
    const theirs = await s.room([s.b]);
    const archived = await s.room([s.a], new Date());
    for (const room of [theirs, ulid(), archived, 'nope']) {
      expect(await s.post(room)).toEqual({ ok: false, text: ROOMS_NOT_FOUND_TEXT });
    }
    expect(await s.events()).toEqual([]);
    expect(await s.turns(archived)).toEqual([]);
  });

  it('refuses a post whose thread is a room, member or not, and one with no solo thread', async () => {
    const s = await seed();
    const room = await s.room([s.a]);
    const refused = { ok: false, text: ROOMS_POST_SOLO_ONLY_TEXT };
    expect(await s.post(room, { threadId: room })).toEqual(refused);
    expect(await s.post(room, { threadId: await s.room([s.a], new Date()) })).toEqual(refused);
    const noScope = await executeRooms({
      ...{ pool: worker, userId: s.userId, agentId: s.a, action: 'post' },
      input: { room_id: room, text: 'x' },
    });
    expect(noScope).toEqual(refused);
    expect(await s.events()).toEqual([]);
  });

  it('refuses blank and oversized text', async () => {
    const s = await seed();
    const room = await s.room([s.a]);
    const run = (text: string) =>
      executeRooms({
        ...{ pool: worker, userId: s.userId, agentId: s.a, action: 'post' },
        input: { room_id: room, text },
        post: {
          taskId: s.taskId,
          threadId: s.soloThread,
          requestId: ulid(),
          taint: [],
          maxPerTask: CAP,
        },
      });
    expect(await run('  ')).toMatchObject({ ok: false });
    expect(await run('x'.repeat(4001))).toMatchObject({ ok: false });
    expect(await run('😀'.repeat(4000))).toMatchObject({ ok: true });
  });

  it('caps posts per task across pools, with a plain error, and counts each task apart', async () => {
    const s = await seed();
    const room = await s.room([s.a]);
    for (let i = 0; i < CAP; i += 1) expect(await s.post(room)).toMatchObject({ ok: true });
    const restarted = workerPool();
    try {
      const over = await s.post(room, {}, restarted);
      expect(over).toEqual({
        ok: false,
        text: `limit_reached: this task already posted ${CAP} messages to rooms`,
      });
    } finally {
      await restarted.end();
    }
    expect(await s.events()).toHaveLength(CAP);
    const other = await executeRooms({
      ...{ pool: worker, userId: s.userId, agentId: s.a, action: 'post' },
      input: { room_id: room, text: 'another task' },
      post: {
        taskId: ulid(),
        threadId: s.soloThread,
        requestId: ulid(),
        taint: [],
        maxPerTask: CAP,
      },
    });
    expect(other).toMatchObject({ ok: true });
  });

  it('caps tainted posts per task too: the post cap does not depend on the Guard lifting the hold', async () => {
    const s = await seed();
    const room = await s.room([s.a]);
    const tainted = { taint: ['web'] };
    for (let i = 0; i < CAP; i += 1)
      expect(await s.post(room, tainted)).toMatchObject({ ok: true });
    expect(await s.post(room, tainted)).toEqual({
      ok: false,
      text: `limit_reached: this task already posted ${CAP} messages to rooms`,
    });
    expect(await s.events()).toHaveLength(CAP);
  });

  it('answers a retried post from its first write, without a second row or a cap slot', async () => {
    const s = await seed();
    const room = await s.room([s.a]);
    const requestId = ulid();
    const first = await s.post(room, { requestId });
    expect(await s.post(room, { requestId })).toEqual(first);
    expect(await s.events()).toHaveLength(1);
    expect(await s.turns(room)).toHaveLength(1);
    expect(await s.post(room)).toMatchObject({ ok: true });
    // At the cap, the retry of a post already written still succeeds.
    expect(await s.post(room, { requestId })).toEqual(first);
    expect(await s.post(room)).toMatchObject({ ok: false });
  });

  it('writes one post when two attempts of a request race', async () => {
    const s = await seed();
    const room = await s.room([s.a]);
    const requestId = ulid();
    const [one, two] = await Promise.all([
      s.post(room, { requestId }),
      s.post(room, { requestId }),
    ]);
    expect(one).toEqual(two);
    expect(await s.events()).toHaveLength(1);
  });

  it('keeps the solo reply: findAgentTurn ignores the post, and the reply is written after it', async () => {
    const s = await seed();
    const room = await s.room([s.a]);
    await s.post(room);
    const input = {
      ...{ taskId: s.taskId, userId: s.userId, agentId: s.a, threadId: s.soloThread },
      userText: 'share this',
    } as RunAgentStepInput;
    const outcome = { text: 'done', model: 'm', provider: 'p', inputTokens: 1, outputTokens: 1 };
    const ids = { userTurnId: ulid(), replyId: ulid(), callId: ulid() };
    const replyId = await withUserContext(worker, s.userId, async (c) => {
      expect(await findAgentTurn(c, s.taskId)).toBeUndefined();
      const written = await persist(c, input, outcome, ids);
      expect(await findAgentTurn(c, s.taskId)).toBe(written);
      return written;
    });
    expect(replyId).toBe(ids.replyId);
    const replies = await s.events();
    expect(replies).toHaveLength(2);
    const solo = replies.find((r) => r.id === replyId);
    expect(solo?.payload).toMatchObject({ threadId: s.soloThread, text: 'done' });
    expect(solo?.payload).not.toHaveProperty('via');
    // The reply's own turn did not take a post's cap slot.
    expect(await s.post(room)).toMatchObject({ ok: true });
  });

  it('marks the step executed only after a committed post, and does not taint the result', async () => {
    const s = await seed();
    const room = await s.room([s.a]);
    const step: Parameters<typeof runRoomsCall>[0] = {
      ...{ pool: worker, userId: s.userId, agentId: s.a, taskId: s.taskId },
      threadId: s.soloThread,
      taint: ['web'],
    };
    const use = { toolUseId: 't1', modelName: 'rooms_post', action: 'post', requestId: ulid() };
    const bad = await runRoomsCall(step, { ...use, input: { room_id: ulid(), text: 'x' } });
    expect(bad.result).toMatchObject({ isError: true, content: ROOMS_NOT_FOUND_TEXT });
    expect(step.executed).toBeUndefined();
    const ok = await runRoomsCall(step, { ...use, input: { room_id: room, text: 'x' } });
    expect(ok.result.isError).toBe(false);
    expect(ok.result).not.toHaveProperty('taint');
    expect(String(ok.result.content)).toContain('<untrusted_tool_output');
    expect(step.executed).toBe(true);
    expect((await s.events())[0]?.payload).toMatchObject({ taint: ['web'] });
  });

  it('reaches the executor on the approved retry under the request id the Guard asked about', async () => {
    const s = await seed();
    const room = await s.room([s.a]);
    const proposals: ProposeInput[] = [];
    const outcomes = [Outcome.ASK, Outcome.ALLOW];
    const guard = {
      proposeAction: (p: ProposeInput) => {
        const outcome = outcomes[proposals.length];
        proposals.push(p);
        return Promise.resolve(create(ActionOutcomeSchema, { outcome, approvalId: 'ap1' }));
      },
    } as unknown as GuardClient;
    const ctx: ToolContext = {
      ...{ taskId: s.taskId, userId: s.userId, agentId: s.a, threadId: s.soloThread },
      ...{ definitionVersion: '1', tools: [postTool], guardFor: () => guard, newRequestId: ulid },
      ...{ pool: worker, taint: ['web'], gateEnforced: () => Promise.resolve(false) },
    };
    const use = {
      type: 'tool_use',
      id: 'u1',
      name: 'rooms_post',
      input: { room_id: room, text: 'tainted share' },
    } as ToolUseBlock;
    const batch = await runToolUses(ctx, [use]);
    expect(batch.approvalIds).toEqual(['ap1']);
    expect(await s.events()).toEqual([]);
    const [result] = await resumePending(ctx, batch.pending);
    expect(result?.isError).toBe(false);
    const requestId = batch.pending[0]?.requestId ?? '';
    expect(proposals.map((p) => p.requestId)).toEqual([requestId, requestId]);
    expect(proposals.map((p) => p.taint)).toEqual([['web'], ['web']]);
    const [event] = await s.events();
    expect(event?.id.slice(10)).toBe(requestId.slice(10));
    expect(event?.payload).toMatchObject({ taint: ['web'], text: 'tainted share' });
  });

  it('exposes only a tenant-scoped count of posts: the rooms role cannot read events', async () => {
    const [s, other] = [await seed(), await seed()];
    await s.post(await s.room([s.a]));
    const count = (who: typeof s) =>
      who.inTenant(async (c) => {
        await c.query('SET LOCAL ROLE agent_worker_rooms');
        return (await c.query('SELECT event_log.room_post_count($1) AS n', [s.taskId])).rows[0];
      });
    expect(await count(s)).toEqual({ n: 1 });
    expect(await count(other)).toEqual({ n: 0 });
    await expect(
      s.inTenant(async (c) => {
        await c.query('SET LOCAL ROLE agent_worker_rooms');
        return c.query('SELECT 1 FROM event_log.event LIMIT 1');
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
