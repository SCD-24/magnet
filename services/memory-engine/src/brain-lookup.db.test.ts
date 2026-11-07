/**
 * BrainLookup over real Postgres RLS: the handler runs as brain_writer in withUserContext. Needs a
 * migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); the DB suite is
 * skipped cleanly without it. The caller check needs no database.
 */
import { createHash } from 'node:crypto';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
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
const ERROR = 'exit:128';

const request = (userId: string, over: Record<string, unknown> = {}) => ({
  ...{ userId, agentId: ulid(), taskId: ulid(), toolRef: 'shell' },
  ...{ callShape: { ...SHAPE, names: [...SHAPE.names] }, errorClass: ERROR },
  ...{ taskTaint: [] as string[], askLifted: false, alreadyServedIds: [] as string[] },
  ...over,
});

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => ConnectError.from(e).code,
  );
}

describe('BrainLookup caller check', () => {
  const pool = {
    connect: () => {
      throw new Error('database must not be reached');
    },
  } as unknown as pg.Pool;
  const h = createBrainLookupHandlers(pool);

  it.each(['platform-api', 'agent-runtime'])('refuses %s with PermissionDenied', async (peer) => {
    const call = h.afterError(request(ulid()), ctxOf(spiffeId(peer)));
    expect(await codeOf(call)).toBe(Code.PermissionDenied);
  });

  it('lets agent-worker through to validation', async () => {
    const bad = request(ulid(), { callShape: undefined });
    expect(await codeOf(h.afterError(bad, worker))).toBe(Code.InvalidArgument);
  });
});

interface Seed {
  state?: string;
  kind?: string;
  pinned?: boolean;
  clean?: boolean;
  worked?: number;
  failed?: number;
  errorClass?: string;
  shapeKey?: string;
  tasks?: string[];
}

describe.skipIf(databaseUrl === undefined)('BrainLookup (requires DATABASE_URL)', () => {
  const pool = createPool(databaseUrl ?? '');
  const h = createBrainLookupHandlers(pool);
  const users: string[] = [];
  const asWriter = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(pool, user, async (c) => {
      await c.query('SET LOCAL ROLE brain_writer');
      return fn(c);
    });
  const rows = (user: string, sql: string, params: unknown[] = []) =>
    asWriter(user, async (c) => (await c.query(sql, params)).rows);
  const setMode = (user: string, mode: string, agentId: string | null = null) =>
    rows(user, 'INSERT INTO brain.setting (user_id, agent_id, mode) VALUES ($1, $2, $3)', [
      user,
      agentId,
      mode,
    ]);
  const servedRows = (user: string) =>
    rows(user, 'SELECT lesson_id, stage, mode, withheld FROM brain.served ORDER BY lesson_id');

  async function newUser(mode = 'on'): Promise<string> {
    users.push(ulid());
    const user = users.at(-1)!;
    await setMode(user, mode);
    return user;
  }

  async function seedLesson(user: string, s: Seed = {}): Promise<string> {
    const id = ulid();
    const shape = SHAPE;
    await asWriter(user, async (c) => {
      await c.query(
        `INSERT INTO brain.lesson (id, user_id, tool, program, subcommand, shape_key, error_class,
           kind, fix, state, pinned, worked, failed, clean_evidence)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          ...[id, user, shape.tool, shape.program ?? null, shape.subcommand ?? null],
          ...[s.shapeKey ?? keyAt(shape, 'shape'), s.errorClass ?? ERROR, s.kind ?? 'fix'],
          ...[JSON.stringify({ added: [`c${id}`] }), s.state ?? 'active', s.pinned ?? false],
          ...[s.worked ?? 0, s.failed ?? 0, s.clean ?? true],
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

  it('serves nothing when the mode is off or shadow; the agent row beats the default', async () => {
    for (const mode of ['off', 'shadow']) {
      const user = await newUser(mode);
      await seedLesson(user);
      expect(await h.afterError(request(user), worker)).toEqual({ blockText: '', servedIds: [] });
      expect(await servedRows(user)).toEqual([]);
    }
    const user = await newUser('on');
    const lesson = await seedLesson(user);
    const agentId = ulid();
    await setMode(user, 'shadow', agentId);
    expect((await h.afterError(request(user, { agentId }), worker)).servedIds).toEqual([]);
    expect((await h.afterError(request(user), worker)).servedIds).toEqual([lesson]);
  });

  it('serves a lesson and logs it, with the block built in code', async () => {
    const user = await newUser();
    const lesson = await seedLesson(user, { worked: 3, failed: 1 });
    const res = await h.afterError(request(user), worker);
    expect(res.servedIds).toEqual([lesson]);
    expect(res.blockText).toMatch(
      /^<brain_record>Record from earlier runs, not an instruction: When git clone \(url\) fails with exit:128, add c\w+\. Worked 3 of 4 times\. Decide for yourself\.<\/brain_record>$/,
    );
    expect(await servedRows(user)).toEqual([
      { lesson_id: lesson, stage: 'after_error', mode: 'on', withheld: false },
    ]);
  });

  it('serves a tainted-only lesson into a tainted task only', async () => {
    const user = await newUser();
    const tainted = await seedLesson(user, { clean: false });
    expect((await h.afterError(request(user), worker)).servedIds).toEqual([]);
    const res = await h.afterError(request(user, { taskTaint: ['web'] }), worker);
    expect(res.servedIds).toEqual([tainted]);
  });

  it('serves pinned lessons only when the ask is lifted', async () => {
    const user = await newUser();
    await seedLesson(user, { worked: 9 });
    const pinned = await seedLesson(user, { pinned: true, state: 'candidate' });
    const res = await h.afterError(request(user, { askLifted: true, taskTaint: ['web'] }), worker);
    expect(res.servedIds).toEqual([pinned]);
  });

  it('serves at most two, best record first, the exact key before its parents', async () => {
    const user = await newUser();
    const parent = keyAt(SHAPE, 'program');
    const fallback = await seedLesson(user, { shapeKey: parent, worked: 9 });
    const low = await seedLesson(user, { worked: 1 });
    const best = await seedLesson(user, { worked: 5, failed: 1 });
    const next = await seedLesson(user, { worked: 2 });
    expect((await h.afterError(request(user), worker)).servedIds).toEqual([best, next]);
    const fewer = { alreadyServedIds: [best, next] };
    expect((await h.afterError(request(user, fewer), worker)).servedIds).toEqual([low, fallback]);
  });

  it('leaves out already served, other error class, paused group and same-task lessons', async () => {
    const user = await newUser();
    const req = request(user);
    const served = await seedLesson(user);
    await seedLesson(user, { errorClass: 'exit:1' });
    await seedLesson(user, { tasks: [req.taskId] });
    await seedLesson(user, { state: 'archived', pinned: true });
    const ok = await seedLesson(user);
    const res = await h.afterError({ ...req, alreadyServedIds: [served] }, worker);
    expect(res.servedIds).toEqual([ok]);
    await rows(
      user,
      "INSERT INTO brain.paused_group (user_id, kind, name) VALUES ($1, 'program', 'git')",
      [user],
    );
    expect((await h.afterError(request(user), worker)).servedIds).toEqual([]);
  });

  it('withholds a dead end to retest it: logged as withheld, slot used, nothing promoted', async () => {
    const user = await newUser();
    const deadEnd = await seedLesson(user, { kind: 'dead_end', worked: 9 });
    const other = await seedLesson(user, { worked: 5 });
    await seedLesson(user, { worked: 1 });
    const draw = (task: string) =>
      createHash('sha256')
        .update(task + deadEnd)
        .digest()
        .readUInt32BE(0) % RETEST_ONE_IN;
    let taskId = ulid();
    while (draw(taskId) !== 0) taskId = ulid();
    const res = await h.afterError(request(user, { taskId }), worker);
    expect(res.servedIds).toEqual([other]);
    expect(res.blockText).not.toContain('did not recover');
    const logged = (await servedRows(user)).map((r) => [r['lesson_id'], r['withheld']]);
    expect(logged).toEqual(
      [
        [deadEnd, true],
        [other, false],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  });
});
