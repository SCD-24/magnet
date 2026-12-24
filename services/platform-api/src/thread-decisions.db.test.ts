import { withUserContext } from '@magnet/db';
import { ThreadDecisions } from '@magnet/api-contract';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startRoomsHarness } from './rooms-harness.js';
import type { Caller, RoomsHarness } from './rooms-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const ulid = monotonicFactory();
const INSERT_SQL = `INSERT INTO runtime.decision_record
  (id, user_id, thread_id, agent_id, text, taint, source, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;
const MINUTE = 60_000;

describe.skipIf(databaseUrl === undefined)(
  'GET /v1/threads/:id/decisions (requires DATABASE_URL)',
  () => {
    let h: RoomsHarness;

    beforeAll(async () => {
      h = await startRoomsHarness(databaseUrl ?? '');
    });
    afterAll(async () => {
      await h.close();
    });

    type Rec = { id?: string; text?: string; taint?: string[]; agent?: string | null; at?: number };
    const put = async (user: string, thread: string, r: Rec = {}): Promise<string> => {
      const id = r.id ?? ulid();
      const agent = r.agent === undefined ? h.agentA : r.agent;
      const source = agent === null ? 'user' : 'agent';
      const at = new Date(Date.UTC(2026, 11, 1) + (r.at ?? 0) * MINUTE);
      const params = [
        id,
        user,
        thread,
        agent,
        r.text ?? 'we use Postgres',
        r.taint ?? [],
        source,
        at,
      ];
      await withUserContext(h.admin, user, (c) => c.query(INSERT_SQL, params));
      return id;
    };
    const list = async (thread: string, who: Caller): Promise<ThreadDecisions> => {
      const res = await h.call('GET', `/v1/threads/${thread}/decisions`, who);
      expect(res.status).toBe(HTTP_OK);
      return ThreadDecisions.parse(await res.json());
    };

    it("answers the caller's records of one thread, oldest first, with tainted from the labels", async () => {
      const thread = ulid();
      const later = await put(h.userA, thread, { text: 'second', at: 2, taint: ['web'] });
      const first = await put(h.userA, thread, { text: 'first', at: 1 });
      const mine = await put(h.userA, thread, { text: 'by me', at: 3, agent: null });
      await put(h.userA, ulid(), { text: 'another thread' });
      const body = await list(thread, 'a');
      expect(body.decisions.map((d) => [d.id, d.tainted, d.source])).toEqual([
        [first, false, 'agent'],
        [later, true, 'agent'],
        [mine, false, 'user'],
      ]);
      expect(body.decisions[0]).toMatchObject({ text: 'first', agentId: h.agentA });
      expect(body.decisions[2]).toMatchObject({ agentId: null });
      expect(JSON.stringify(body)).not.toContain('web');
    });

    it("answers an empty list, not an error, for another user's thread and for an unknown thread", async () => {
      const thread = ulid();
      await put(h.userA, thread, { text: 'secret' });
      expect(await list(thread, 'b')).toEqual({ decisions: [] });
      expect(await list(ulid(), 'a')).toEqual({ decisions: [] });
      expect((await list(thread, 'a')).decisions).toHaveLength(1);
    });

    it("does not show user B's records of a shared thread id to user A", async () => {
      const thread = ulid();
      await put(h.userA, thread, { text: 'a-record' });
      await put(h.userB, thread, { text: 'b-record', agent: h.agentB });
      expect((await list(thread, 'a')).decisions.map((d) => d.text)).toEqual(['a-record']);
      expect((await list(thread, 'b')).decisions.map((d) => d.text)).toEqual(['b-record']);
    });

    it("does not list a fork parent's records in the fork: records belong to one thread", async () => {
      const parent = ulid();
      const fork = ulid();
      await put(h.userA, parent, { text: 'parent record' });
      const forkSql = `INSERT INTO runtime.thread_state
      (thread_id, user_id, agent_id, title, parent_thread_id, parent_cutoff_at)
      VALUES ($1, $2, $3, 'fork', $4, now())`;
      await withUserContext(h.admin, h.userA, (c) =>
        c.query(forkSql, [fork, h.userA, h.agentA, parent]),
      );
      expect(await list(fork, 'a')).toEqual({ decisions: [] });
      expect((await list(parent, 'a')).decisions).toHaveLength(1);
    });

    it('answers at most 50 records, the oldest first', async () => {
      const thread = ulid();
      for (let i = 0; i < 50; i += 1) await put(h.userA, thread, { text: `r${String(i)}`, at: i });
      const body = await list(thread, 'a');
      expect(body.decisions).toHaveLength(50);
      expect(body.decisions[0]?.text).toBe('r0');
      expect(body.decisions[49]?.text).toBe('r49');
    });

    it('reads as platform_api_threads: it holds SELECT only, on the listed columns', async () => {
      const res = await h.admin.query<{ priv: string; col: string }>(
        `SELECT p.priv, a.attname AS col
       FROM pg_attribute a CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) AS p (priv)
       WHERE a.attrelid = 'runtime.decision_record'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND has_column_privilege('platform_api_threads', a.attrelid, a.attnum, p.priv)
       ORDER BY 2`,
      );
      const held = res.rows.filter((r) => r.priv !== 'SELECT');
      expect(held).toEqual([]);
      expect(res.rows.map((r) => r.col)).toEqual(
        ['agent_id', 'created_at', 'id', 'source', 'taint', 'text', 'thread_id', 'user_id'].sort(),
      );
      const table = await h.admin.query<{ ok: boolean }>(
        `SELECT bool_or(has_table_privilege('platform_api_threads', 'runtime.decision_record', p)) AS ok
       FROM unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p`,
      );
      expect(table.rows[0]?.ok).toBe(false);
    });

    it('rejects a thread id that is not a ULID', async () => {
      const res = await h.call('GET', '/v1/threads/nope/decisions', 'a');
      expect(res.status).toBe(HTTP_BAD_REQUEST);
    });

    it('has no write route', async () => {
      const thread = ulid();
      const id = await put(h.userA, thread);
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const res = await h.call(method, `/v1/threads/${thread}/decisions`, 'a', {});
        expect(res.status).toBe(404);
      }
      expect((await h.call('DELETE', `/v1/threads/${thread}/decisions/${id}`, 'a')).status).toBe(
        404,
      );
      expect((await list(thread, 'a')).decisions).toHaveLength(1);
    });
  },
);
