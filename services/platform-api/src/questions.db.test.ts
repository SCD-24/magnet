/**
 * Agent option questions over real Postgres RLS: the answer handler authorizes the caller against
 * the question's user, agent and room, validates option ids, writes one question.answered event
 * (idempotent, first answer wins) and the thread history carries the question.* events.
 *
 * The handler and the history readers are called directly (no HTTP server), as the deployed
 * service role: a pool whose role inherits `platform_api_reader` and may SET the event-insert role.
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { createPool, migrate, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listThreadEvents, listThreadPage } from './events.js';
import { handleQuestionAnswer } from './questions.js';
import { insertAgentPair } from './test-helpers.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HOUR_MS = 3_600_000;
const LIMIT = 100;
const TEST_ROLE = 'platform_api_questions_test';
const OPTIONS = [
  { id: 'yes', label: 'Yes' },
  { id: 'no', label: 'No', description: 'Not now' },
];

interface Reply {
  status: number;
  body: Record<string, unknown> | undefined;
}

describe.skipIf(databaseUrl === undefined)('agent questions (requires DATABASE_URL)', () => {
  let admin: pg.Pool;
  let api: pg.Pool;
  let userA: string;
  let userB: string;
  let agentA: string;
  let agentA2: string;
  let agentB: string;

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    [userA, userB] = [ulid(), ulid()];
    admin = createPool(databaseUrl ?? '');
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
        CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_rooms, platform_api_reader;
      END IF;
    END $$`);
    // Like the deployed role: SET-only on the event-insert role, nothing inherited from it.
    await admin.query(
      `GRANT platform_api_room_events TO ${TEST_ROLE} WITH INHERIT FALSE, SET TRUE`,
    );
    api = createPool(databaseUrl ?? '');
    api.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
    const pairA = await insertAgentPair(admin, userA);
    const pairB = await insertAgentPair(admin, userB);
    [agentA, agentA2, agentB] = [pairA.senderAgentId, pairA.recipientAgentId, pairB.senderAgentId];
  });
  afterAll(async () => {
    await Promise.all([admin.end(), api.end()]);
  });

  const hoursFromNow = (hours: number): string =>
    new Date(Date.now() + hours * HOUR_MS).toISOString();

  /** A question.asked event as agent-runtime will write it (no writer exists yet: seeded as the migrator). */
  const ask = async (
    over: {
      user?: string;
      agent?: string;
      threadId?: string;
      multiple?: boolean;
      expires?: string;
    } = {},
  ): Promise<{ id: string; threadId: string }> => {
    const id = ulid();
    const threadId = over.threadId ?? ulid();
    const user = over.user ?? userA;
    const agentId = over.agent ?? agentA;
    const payload = {
      ...{ id, threadId, agentId, question: 'Deploy now?', options: OPTIONS },
      ...{ expiresAt: over.expires ?? hoursFromNow(1) },
      ...(over.multiple === undefined ? {} : { multiple: over.multiple }),
    };
    await withUserContext(admin, user, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, $2, 'question.asked', $3, now(), $4, 'agent-runtime', 'system')`,
        [ulid(), agentId, JSON.stringify(payload), user],
      ),
    );
    return { id, threadId };
  };

  const answer = async (id: string, body: unknown, user = userA): Promise<Reply> => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    let status = 0;
    let out: Reply | undefined;
    const res = {
      writeHead: (s: number) => void (status = s),
      end: (text?: string) =>
        void (out = { status, body: text ? (JSON.parse(text) as Reply['body']) : undefined }),
    };
    await handleQuestionAnswer(
      { pool: api },
      user,
      req as unknown as IncomingMessage,
      `/v1/questions/${id}/answer`,
      res as unknown as ServerResponse,
    );
    return out ?? { status: -1, body: undefined };
  };
  const pick = (id: string, optionIds: string[], user = userA): Promise<Reply> =>
    answer(id, { optionIds }, user);

  /** Every question.answered of `id` that user A can read. */
  const stored = async (
    id: string,
  ): Promise<{ payload: unknown; source: string; trust: string }[]> =>
    (
      await withUserContext(admin, userA, (c) =>
        c.query(
          `SELECT payload, source, trust FROM event_log.event
           WHERE type = 'question.answered' AND payload->>'id' = $1`,
          [id],
        ),
      )
    ).rows;

  it('stores one answer with user trust and answers 204', async () => {
    const { id, threadId } = await ask();
    expect((await pick(id, ['yes'])).status).toBe(HTTP_NO_CONTENT);
    expect(await stored(id)).toEqual([
      {
        payload: { id, threadId, agentId: agentA, optionIds: ['yes'] },
        source: 'platform-api',
        trust: 'user',
      },
    ]);
  });

  it('is idempotent: the same answer again is 204 with one row, another answer is 409', async () => {
    const { id } = await ask();
    expect((await pick(id, ['yes'])).status).toBe(HTTP_NO_CONTENT);
    expect((await pick(id, ['yes'])).status).toBe(HTTP_NO_CONTENT);
    const other = await pick(id, ['no']);
    expect(other.status).toBe(HTTP_CONFLICT);
    expect(other.body).toMatchObject({ code: 'already_answered' });
    expect(await stored(id)).toHaveLength(1);
  });

  it('keeps one answer when answers race', async () => {
    const { id } = await ask({ multiple: true });
    const results = await Promise.all([pick(id, ['yes']), pick(id, ['no']), pick(id, ['yes'])]);
    const codes = results.map((r) => r.status);
    expect(codes.every((s) => s === HTTP_NO_CONTENT || s === HTTP_CONFLICT)).toBe(true);
    expect(codes).toContain(HTTP_NO_CONTENT);
    expect(await stored(id)).toHaveLength(1);
  });

  it('refuses ids that are not options and several ids for a single choice', async () => {
    const { id } = await ask();
    expect((await pick(id, ['maybe'])).status).toBe(HTTP_BAD_REQUEST);
    expect((await pick(id, ['yes', 'no'])).status).toBe(HTTP_BAD_REQUEST);
    expect(await stored(id)).toHaveLength(0);
    const many = await ask({ multiple: true });
    expect((await pick(many.id, ['no', 'yes'])).status).toBe(HTTP_NO_CONTENT);
    expect((await stored(many.id))[0]?.payload).toMatchObject({ optionIds: ['yes', 'no'] });
  });

  it('is 404 for an unknown question, another user’s question and an expired one', async () => {
    const mine = await ask();
    expect((await pick(ulid(), ['yes'])).status).toBe(HTTP_NOT_FOUND);
    expect((await pick(mine.id, ['yes'], userB)).status).toBe(HTTP_NOT_FOUND);
    const old = await ask({ expires: hoursFromNow(-1) });
    expect((await pick(old.id, ['yes'])).status).toBe(HTTP_NOT_FOUND);
    expect(await stored(mine.id)).toHaveLength(0);
    expect(await stored(old.id)).toHaveLength(0);
  });

  it('is 403 for a question of an agent the caller does not own', async () => {
    // A question of user A naming user B's agent: possible only by a forged event, still refused.
    const { id } = await ask({ agent: agentB });
    expect((await pick(id, ['yes'])).status).toBe(HTTP_FORBIDDEN);
    expect(await stored(id)).toHaveLength(0);
  });

  it('is 403 for a room question of an agent that is not a member of the room', async () => {
    const roomId = ulid();
    await withUserContext(admin, userA, async (c) => {
      await c.query(
        'INSERT INTO runtime.room (id, user_id, title, lead_agent_id) VALUES ($1, $2, $3, $4)',
        [...[roomId, userA, 'Ops', agentA2]],
      );
      await c.query(
        'INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)',
        [...[roomId, userA, agentA2]],
      );
    });
    const outsider = await ask({ threadId: roomId, agent: agentA });
    expect((await pick(outsider.id, ['yes'])).status).toBe(HTTP_FORBIDDEN);
    const member = await ask({ threadId: roomId, agent: agentA2 });
    expect((await pick(member.id, ['yes'])).status).toBe(HTTP_NO_CONTENT);
  });

  it('shows question.* events in the thread history, plain and paged, to their user only', async () => {
    const { id, threadId } = await ask();
    await pick(id, ['no']);
    const types = async (user: string): Promise<string[][]> => {
      const plain = await listThreadEvents(api, user, threadId, null, LIMIT);
      const page = await listThreadPage(api, user, threadId, null, 10);
      return [plain, page.events].map((items) => items.map((e) => e.type));
    };
    const expected = ['question.asked', 'question.answered'];
    expect(await types(userA)).toEqual([expected, expected]);
    expect(await types(userB)).toEqual([[], []]);
  });

  it('lists the three question.* types explicitly: another question.* type is in no history or index (#964)', async () => {
    const { threadId } = await ask();
    await withUserContext(admin, userA, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, 'question.future', $2, now(), $3, 'test', 'system')`,
        [ulid(), JSON.stringify({ id: ulid(), threadId }), userA],
      ),
    );
    const plain = await listThreadEvents(api, userA, threadId, null, LIMIT);
    const page = await listThreadPage(api, userA, threadId, null, 10);
    expect(plain.map((e) => e.type)).toEqual(['question.asked']);
    expect(page.events.map((e) => e.type)).toEqual(['question.asked']);
    const predicates = await admin.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'event_log' AND indexname IN
         ('event_user_question_thread_idx', 'event_user_question_id_idx')`,
    );
    expect(predicates.rows.map((r) => r.indexname).sort()).toEqual([
      'event_user_question_id_idx',
      'event_user_question_thread_idx',
    ]);
    for (const { indexdef } of predicates.rows) {
      expect(indexdef).toContain("'question.asked'");
      expect(indexdef).toContain("'question.answered'");
      expect(indexdef).toContain("'question.expired'");
      expect(indexdef).not.toContain('~~');
    }
  });

  it('lets no service role forge question events', async () => {
    const { id } = await ask();
    const forged = (role: string, type: string, source: string, trust: string): Promise<unknown> =>
      withUserContext(admin, userA, async (c) => {
        await c.query(`SET LOCAL ROLE ${role}`);
        return c.query(
          `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, $2, $3, now(), $4, $5, $6)`,
          [ulid(), type, JSON.stringify({ id }), userA, source, trust],
        );
      });
    const forge = ['platform_api_room_events', 'platform-api', 'user'] as const;
    await expect(forged(forge[0], 'question.asked', forge[1], forge[2])).rejects.toThrow();
    await expect(forged(forge[0], 'question.expired', forge[1], forge[2])).rejects.toThrow();
    await expect(forged(forge[0], 'question.answered', forge[1], 'system')).rejects.toThrow();
    await expect(
      forged('platform_api_files', 'question.answered', 'platform-api', 'user'),
    ).rejects.toThrow();
    await expect(
      forged('runtime_service', 'question.answered', 'agent-runtime', 'system'),
    ).rejects.toThrow();
  });
});
