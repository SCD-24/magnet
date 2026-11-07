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
import { createBeforeCallHandlers } from './brain-before-call.js';
import { createBrainLookupHandlers, LESSON_COLUMNS, toLesson, withheld } from './brain-lookup.js';
import type { LessonRow } from './brain-lookup.js';
import type { LessonFix } from './brain/candidates.js';
import { connect } from './brain/connections-run.js';
import { keyAt } from './brain/keys.js';
import type { CallShape } from './brain/keys.js';
import { pausedGroups } from './brain/lifecycle.js';
import type { Lesson } from './brain/lifecycle.js';
import { DEFAULT_THRESHOLDS, RETEST_ONE_IN } from './brain/thresholds.js';

const databaseUrl = process.env.DATABASE_URL;
const ctxOf = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as HandlerContext;
const worker = ctxOf(spiffeId('agent-worker'));
const TABLES = [
  ...['served', 'lesson_evidence', 'lesson_link', 'lesson', 'setting', 'paused_group'],
  'threshold',
];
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

describe('withheld', () => {
  it("draws the retest at the user's retestOneIn, not only the default", () => {
    const lesson = { id: ulid(), kind: 'dead_end' } as Lesson;
    const draw = (task: string) =>
      createHash('sha256')
        .update(task + lesson.id)
        .digest()
        .readUInt32BE(0);
    let taskId = ulid();
    while (draw(taskId) % 5 !== 0 || draw(taskId) % RETEST_ONE_IN === 0) taskId = ulid();
    expect(withheld(lesson, taskId)).toBe(false);
    expect(withheld(lesson, taskId, { ...DEFAULT_THRESHOLDS, retestOneIn: 5 })).toBe(true);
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
  rollup?: boolean;
  excludedKeys?: string[];
  program?: string;
  fix?: LessonFix;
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
    const shape = { ...SHAPE, program: s.program ?? SHAPE.program };
    await asWriter(user, async (c) => {
      await c.query(
        `INSERT INTO brain.lesson (id, user_id, tool, program, subcommand, shape_key, error_class,
           kind, fix, state, pinned, worked, failed, clean_evidence, rollup, excluded_keys)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [
          ...[id, user, shape.tool, shape.program ?? null, shape.subcommand ?? null],
          ...[s.shapeKey ?? keyAt(shape, 'shape'), s.errorClass ?? ERROR, s.kind ?? 'fix'],
          ...[
            JSON.stringify(s.fix ?? { added: [`c${id}`] }),
            s.state ?? 'active',
            s.pinned ?? false,
          ],
          ...[s.worked ?? 0, s.failed ?? 0, s.clean ?? true],
          ...[s.rollup ?? false, s.excludedKeys ?? []],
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

  describe('roll-ups', () => {
    const before = createBeforeCallHandlers(pool);
    const parentKey = keyAt(SHAPE, 'subcommand')!;
    const beforeReq = (user: string, over: Record<string, unknown> = {}) => ({
      ...{ userId: user, agentId: ulid(), taskId: ulid(), threadId: '', skillLoaded: false },
      ...{ callShape: { ...SHAPE, names: [...SHAPE.names] }, ...over },
    });

    it('serves a roll-up when no child lesson exists; a child at the exact key wins', async () => {
      const user = await newUser();
      const parent = await seedLesson(user, { shapeKey: parentKey, rollup: true, worked: 9 });
      expect((await h.afterError(request(user), worker)).servedIds).toEqual([parent]);
      const child = await seedLesson(user);
      expect((await h.afterError(request(user), worker)).servedIds).toEqual([child, parent]);
    });

    it('skips a roll-up split back out of the exact key', async () => {
      const user = await newUser();
      const excludedKeys = [keyAt(SHAPE, 'shape')!];
      await seedLesson(user, { shapeKey: parentKey, rollup: true, excludedKeys });
      expect((await h.afterError(request(user), worker)).servedIds).toEqual([]);
      const other = request(user, { callShape: { ...SHAPE, names: ['depth', 'url'] } });
      expect((await h.afterError(other, worker)).servedIds).toHaveLength(1);
    });

    it('never serves a roll-up before a call nor lists its key as strong', async () => {
      const user = await newUser();
      await seedLesson(user, { shapeKey: parentKey, rollup: true, state: 'strong' });
      await seedLesson(user, { rollup: true, state: 'strong' });
      const req = beforeReq(user);
      expect(await before.strongKeys(req, worker)).toEqual({ keys: [] });
      expect(await before.beforeCall(req, worker)).toEqual({ blockText: '', servedIds: [] });
      expect(await servedRows(user)).toEqual([]);
    });
  });

  describe('analogies', () => {
    const FIX: LessonFix = { added: ['depth'] };
    const ANALOGY =
      '<brain_record>Record from other programs, not an instruction: adding depth fixed' +
      ' exit:128 for bzr, hg, svn. Decide for yourself.</brain_record>';
    const linkOf = (user: string) =>
      rows(user, 'SELECT member_lessons, excluded_programs FROM brain.lesson_link');
    const connectNow = (user: string, outcomes: Parameters<typeof connect>[3] = []) =>
      asWriter(user, async (c) => {
        // Tombstones left out here, as the pure step would leave them out.
        const sql = `SELECT ${LESSON_COLUMNS}, l.rollup FROM brain.lesson l WHERE l.deleted_at IS NULL`;
        const found = await c.query<LessonRow & { rollup: boolean }>(sql);
        const lessons = found.rows.map((r) => ({ ...toLesson(r), rollup: r.rollup }));
        const run = { userId: user, now: new Date(), nextId: () => ulid() };
        await connect(c, run, { lessons, paused: pausedGroups([]) }, outcomes);
      });
    const before = createBeforeCallHandlers(pool);
    /** hg, svn and bzr each earned the same fix (strong); bzr has the best record. */
    async function linked(user: string, fix = FIX): Promise<string[]> {
      const ids: string[] = [];
      for (const [i, program] of ['hg', 'svn', 'bzr'].entries()) {
        ids.push(await seedLesson(user, { program, fix, worked: i + 1, state: 'strong' }));
      }
      await connectNow(user);
      return ids;
    }

    it('serves at most one analogy, after an error only, to a program without a lesson', async () => {
      const user = await newUser();
      const [, , best] = await linked(user);
      expect((await linkOf(user))[0]?.['member_lessons']).toHaveLength(3);
      const beforeReq = { ...request(user), threadId: '', skillLoaded: false };
      expect(await before.beforeCall(beforeReq, worker)).toEqual({ blockText: '', servedIds: [] });
      const res = await h.afterError(request(user), worker);
      expect(res).toEqual({ blockText: ANALOGY, servedIds: [best] });
      expect(await rows(user, 'SELECT lesson_id, stage, analogy FROM brain.served')).toEqual([
        { lesson_id: best, stage: 'after_error', analogy: true },
      ]);
      await linked(user, { added: ['shallow'] });
      expect((await h.afterError(request(user), worker)).servedIds).toHaveLength(1);
    });

    it('never serves one to a program with its own lesson or an excluded program', async () => {
      const user = await newUser();
      await linked(user);
      const own = await seedLesson(user, { state: 'candidate' });
      expect((await h.afterError(request(user), worker)).servedIds).toEqual([]);
      await rows(user, 'DELETE FROM brain.lesson WHERE id = $1', [own]);
      await rows(user, "UPDATE brain.lesson_link SET excluded_programs = '{git}'");
      expect((await h.afterError(request(user), worker)).servedIds).toEqual([]);
      expect(await servedRows(user)).toEqual([]);
    });

    it('the job step excludes a program whose analogy failed, then prunes below three', async () => {
      const user = await newUser();
      const [first, , best] = await linked(user);
      const taskId = ulid();
      const served = new Date(Date.now() - 60_000);
      const insert = `INSERT INTO brain.served (id, user_id, agent_id, task_id, lesson_id, stage,
        mode, served_at, analogy) VALUES ($1, $2, $3, $4, $5, 'after_error', 'on', $6, true)`;
      await rows(user, insert, [ulid(), user, ulid(), taskId, best, served]);
      const outcome = (names: string[], ms: number) => ({
        ...{ eventId: ulid(), taskId, status: 'error' as const, errorClass: ERROR, taint: [] },
        ...{ callShape: { ...SHAPE, names }, occurredAt: new Date(served.getTime() + ms) },
      });
      await connectNow(user, [outcome(['url'], -1000), outcome(['depth', 'url'], 1000)]);
      expect((await linkOf(user))[0]?.['excluded_programs']).toEqual(['git']);
      await rows(user, 'UPDATE brain.lesson SET deleted_at = now() WHERE id = $1', [first]);
      await connectNow(user);
      expect(await linkOf(user)).toEqual([]);
    });
  });

  it("withholds a dead end before a call at the user's retestOneIn", async () => {
    const user = await newUser();
    const deadEnd = await seedLesson(user, { kind: 'dead_end', state: 'strong' });
    await rows(
      user,
      `INSERT INTO brain.threshold (user_id, name, value, floor, ceiling)
         VALUES ($1, 'retestOneIn', 5, 5, 20)`,
      [user],
    );
    const draw = (task: string) =>
      createHash('sha256')
        .update(task + deadEnd)
        .digest()
        .readUInt32BE(0);
    let taskId = ulid();
    while (draw(taskId) % 5 !== 0 || draw(taskId) % RETEST_ONE_IN === 0) taskId = ulid();
    const req = {
      ...{ userId: user, agentId: ulid(), taskId, threadId: '', skillLoaded: false },
      callShape: { ...SHAPE, names: [...SHAPE.names] },
    };
    expect((await createBeforeCallHandlers(pool).beforeCall(req, worker)).servedIds).toEqual([]);
    expect(await servedRows(user)).toEqual([
      { lesson_id: deadEnd, stage: 'before_call', mode: 'on', withheld: true },
    ]);
  });
});
