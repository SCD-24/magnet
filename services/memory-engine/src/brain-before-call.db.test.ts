/**
 * BrainLookup StrongKeys and BeforeCall over real Postgres RLS (as brain_writer in
 * withUserContext), and the brain.lesson_served events of both stages. Needs a migrated Postgres
 * (`DATABASE_URL`, a non-superuser login so RLS applies); the DB suite is skipped cleanly without
 * it. The caller check needs no database.
 */
import { createHash } from 'node:crypto';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { createBeforeCallHandlers } from './brain-before-call.js';
import { createBrainLookupHandlers } from './brain-lookup.js';
import { keyAt } from './brain/keys.js';
import type { CallShape } from './brain/keys.js';
import { RETEST_ONE_IN } from './brain/thresholds.js';

const databaseUrl = process.env.DATABASE_URL;
const ctxOf = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as HandlerContext;
const worker = ctxOf(spiffeId('agent-worker'));
const TABLES = ['served', 'lesson_evidence', 'lesson', 'setting', 'paused_group'];
const SHAPE: CallShape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['url'] };
const OTHER: CallShape = { tool: 'shell', program: 'npm', subcommand: 'ci', names: [] };
const KEY = keyAt(SHAPE, 'shape')!;
const EMPTY = { blockText: '', servedIds: [] };

const request = (userId: string, over: Record<string, unknown> = {}) => ({
  ...{ userId, agentId: ulid(), taskId: ulid(), threadId: ulid(), toolRef: 'shell' },
  ...{ callShape: { ...SHAPE, names: [...SHAPE.names] }, skillLoaded: false },
  ...over,
});
const keysRequest = (userId: string) => ({ userId, agentId: ulid(), taskId: ulid() });

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => ConnectError.from(e).code,
  );
}

describe('StrongKeys and BeforeCall caller check', () => {
  const pool = {
    connect: () => {
      throw new Error('database must not be reached');
    },
  } as unknown as pg.Pool;
  const h = createBeforeCallHandlers(pool);

  it.each(['platform-api', 'agent-runtime'])('refuses %s with PermissionDenied', async (peer) => {
    const ctx = ctxOf(spiffeId(peer));
    expect(await codeOf(h.strongKeys(keysRequest(ulid()), ctx))).toBe(Code.PermissionDenied);
    expect(await codeOf(h.beforeCall(request(ulid()), ctx))).toBe(Code.PermissionDenied);
  });

  it('lets agent-worker through to validation', async () => {
    const bad = request(ulid(), { callShape: undefined });
    expect(await codeOf(h.beforeCall(bad, worker))).toBe(Code.InvalidArgument);
    const badKeys = { ...keysRequest(ulid()), taskId: 'x' };
    expect(await codeOf(h.strongKeys(badKeys, worker))).toBe(Code.InvalidArgument);
  });
});

interface Seed {
  state?: string;
  kind?: string;
  pinned?: boolean;
  clean?: boolean;
  deleted?: boolean;
  worked?: number;
  shape?: CallShape;
  shapeKey?: string;
  tasks?: string[];
}

describe.skipIf(databaseUrl === undefined)(
  'StrongKeys and BeforeCall (requires DATABASE_URL)',
  () => {
    const pool = createPool(databaseUrl ?? '');
    const h = createBeforeCallHandlers(pool);
    const users: string[] = [];
    const asWriter = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>) =>
      withUserContext(pool, user, async (c) => {
        await c.query('SET LOCAL ROLE brain_writer');
        return fn(c);
      });
    const rows = (user: string, sql: string, params: unknown[] = []) =>
      asWriter(user, async (c) => (await c.query(sql, params)).rows);
    const servedRows = (user: string) =>
      rows(user, 'SELECT lesson_id, stage, withheld FROM brain.served ORDER BY lesson_id');
    // brain_writer cannot read event_log.event; the test login reads it under the tenant's RLS.
    const events = (user: string) =>
      withUserContext(pool, user, async (c) => {
        const sql = `SELECT agent_id, task_id, source, trust, payload FROM event_log.event
        WHERE type = 'brain.lesson_served' ORDER BY payload->>'stage'`;
        return (await c.query(sql)).rows;
      });

    async function newUser(mode = 'on'): Promise<string> {
      users.push(ulid());
      const user = users.at(-1)!;
      await rows(
        user,
        'INSERT INTO brain.setting (user_id, agent_id, mode) VALUES ($1, NULL, $2)',
        [user, mode],
      );
      return user;
    }

    async function seedLesson(user: string, s: Seed = {}): Promise<string> {
      const id = ulid();
      const shape = s.shape ?? SHAPE;
      await asWriter(user, async (c) => {
        await c.query(
          `INSERT INTO brain.lesson (id, user_id, tool, program, subcommand, shape_key, error_class,
           kind, fix, state, pinned, worked, clean_evidence, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'exit:128', $7, $8, $9, $10, $11, $12, $13)`,
          [
            ...[id, user, shape.tool, shape.program ?? null, shape.subcommand ?? null],
            ...[s.shapeKey ?? keyAt(shape, 'shape'), s.kind ?? 'fix'],
            ...[JSON.stringify({ added: [`c${id}`] }), s.state ?? 'strong', s.pinned ?? false],
            ...[s.worked ?? 0, s.clean ?? true, s.deleted === true ? new Date() : null],
          ],
        );
        for (const task of s.tasks ?? []) {
          await c.query(
            `INSERT INTO brain.lesson_evidence (id, user_id, lesson_id, task_id, event_id, outcome,
             occurred_at) VALUES ($1, $2, $3, $4, $5, 'observed', now())`,
            [ulid(), user, id, task, ulid()],
          );
        }
      });
      return id;
    }

    afterAll(async () => {
      for (const user of users) {
        await asWriter(user, async (c) => {
          for (const t of TABLES) await c.query(`DELETE FROM brain.${t}`);
        });
      }
      await pool.end();
    });

    it('serves nothing and lists no keys when the mode is off or shadow', async () => {
      for (const mode of ['off', 'shadow']) {
        const user = await newUser(mode);
        await seedLesson(user);
        expect(await h.strongKeys(keysRequest(user), worker)).toEqual({ keys: [] });
        expect(await h.beforeCall(request(user), worker)).toEqual(EMPTY);
        expect(await servedRows(user)).toEqual([]);
      }
    });

    it('lists and serves only strong or pinned lessons, never archived, deleted or paused', async () => {
      const user = await newUser();
      await seedLesson(user, { state: 'active', worked: 9 });
      const strong = await seedLesson(user, { worked: 1 });
      await seedLesson(user, { shape: OTHER, state: 'candidate', pinned: true });
      await seedLesson(user, {
        shapeKey: keyAt(SHAPE, 'program'),
        state: 'archived',
        pinned: true,
      });
      await seedLesson(user, { shapeKey: keyAt(SHAPE, 'tool'), deleted: true });
      const keys = [KEY, keyAt(OTHER, 'shape')!].sort();
      expect(await h.strongKeys(keysRequest(user), worker)).toEqual({ keys });
      const res = await h.beforeCall(request(user), worker);
      expect(res.servedIds).toEqual([strong]);
      expect(res.blockText).toMatch(
        /^<brain_record>Record from earlier runs, not an instruction: When git clone \(url\) fails with exit:128, add c\w+\. Worked 1 of 1 times\. This call was not run\. Call it again to run it as proposed\.<\/brain_record>$/,
      );
      await rows(
        user,
        "INSERT INTO brain.paused_group (user_id, kind, name) VALUES ($1, 'program', 'git')",
        [user],
      );
      expect(await h.strongKeys(keysRequest(user), worker)).toEqual({
        keys: [keyAt(OTHER, 'shape')],
      });
      expect(await h.beforeCall(request(user), worker)).toEqual(EMPTY);
    });

    it('serves one lesson per call, the exact key only, once per lesson per task', async () => {
      const user = await newUser();
      await seedLesson(user, { shapeKey: keyAt(SHAPE, 'program'), worked: 9 });
      const best = await seedLesson(user, { worked: 5 });
      const next = await seedLesson(user, { worked: 2 });
      const req = request(user);
      expect((await h.beforeCall(req, worker)).servedIds).toEqual([best]);
      expect((await h.beforeCall(req, worker)).servedIds).toEqual([next]);
      expect(await h.beforeCall(req, worker)).toEqual(EMPTY);
      expect((await h.beforeCall(request(user), worker)).servedIds).toEqual([best]);
    });

    it('suppresses the block when the skill is loaded', async () => {
      const user = await newUser();
      await seedLesson(user);
      expect(await h.beforeCall(request(user, { skillLoaded: true }), worker)).toEqual(EMPTY);
      expect(await servedRows(user)).toEqual([]);
    });

    it('applies the trust rule: no tainted-only lessons, none learned from this task', async () => {
      const user = await newUser();
      const req = request(user);
      await seedLesson(user, { clean: false, worked: 9 });
      await seedLesson(user, { tasks: [req.taskId], worked: 8 });
      const pinned = await seedLesson(user, { clean: false, pinned: true });
      expect((await h.beforeCall(req, worker)).servedIds).toEqual([pinned]);
    });

    it('withholds a dead end to retest it: logged as withheld, no event, never again', async () => {
      const user = await newUser();
      const deadEnd = await seedLesson(user, { kind: 'dead_end', worked: 9 });
      const draw = (task: string) =>
        createHash('sha256')
          .update(task + deadEnd)
          .digest()
          .readUInt32BE(0) % RETEST_ONE_IN;
      let taskId = ulid();
      while (draw(taskId) !== 0) taskId = ulid();
      const req = request(user, { taskId });
      expect(await h.beforeCall(req, worker)).toEqual(EMPTY);
      expect(await servedRows(user)).toEqual([
        { lesson_id: deadEnd, stage: 'before_call', withheld: true },
      ]);
      expect(await events(user)).toEqual([]);
      expect(await h.beforeCall(req, worker)).toEqual(EMPTY);
    });

    it('writes a brain.lesson_served event per served row of both stages', async () => {
      const user = await newUser();
      const lesson = await seedLesson(user, { worked: 4 });
      const req = request(user);
      await h.beforeCall(req, worker);
      const after = { ...req, errorClass: 'exit:128', taskTaint: [], askLifted: false };
      await createBrainLookupHandlers(pool).afterError({ ...after, alreadyServedIds: [] }, worker);
      const served = await rows(user, 'SELECT id, stage FROM brain.served ORDER BY stage');
      const title = `When git clone (url) fails with exit:128, add c${lesson}.`;
      const ids = { taskId: req.taskId, threadId: req.threadId, agentId: req.agentId };
      const row = { agent_id: req.agentId, task_id: req.taskId, source: 'memory-engine' };
      const payload = (s: Record<string, unknown>) => ({
        ...{ ...ids, lessonId: lesson, servedId: s['id'], stage: s['stage'] },
        ...{ title, workedCount: 4 },
      });
      const expected = served.map((s) => ({ ...row, trust: 'system', payload: payload(s) }));
      expect(await events(user)).toEqual(expected);
    });

    it('serves without an event when the thread id is empty', async () => {
      const user = await newUser();
      const lesson = await seedLesson(user);
      const res = await h.beforeCall(request(user, { threadId: '' }), worker);
      expect(res.servedIds).toEqual([lesson]);
      expect(await events(user)).toEqual([]);
    });
  },
);
