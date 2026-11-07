/**
 * BrainAdmin over real Postgres RLS: handlers run as brain_writer in withUserContext. Needs a
 * migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); the DB suite is
 * skipped cleanly without it. The caller check needs no database.
 */
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import { BrainMode, GroupKind } from '@magnet/guard-proto';
import { createLogger, peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { MAX_USER_TEXT_CHARS, createBrainAdminHandlers } from './brain-admin.js';
import { runBrainJob } from './brain/job.js';
import { keyAt } from './brain/keys.js';
import type { CallShape } from './brain/keys.js';

const databaseUrl = process.env.DATABASE_URL;
const logger = createLogger('memory-engine-brain-admin-test', 'silent');
const ctxOf = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as HandlerContext;
const platform = ctxOf(spiffeId('platform-api'));
const TABLES = [
  ...['served', 'lesson_evidence', 'lesson', 'base_rate'],
  ...['job_state', 'setting', 'paused_group'],
];
const NOW = new Date('2026-06-01T00:00:00Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const FAIL: CallShape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['url'] };
const EVENT_SQL = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, 'tool.outcome', $4, $5, $6, 'test', 'system')`;

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => ConnectError.from(e).code,
  );
}

describe('BrainAdmin caller check', () => {
  const pool = {
    connect: () => {
      throw new Error('database must not be reached');
    },
  } as unknown as pg.Pool;
  const h = createBrainAdminHandlers(pool, logger);
  const worker = ctxOf(spiffeId('agent-worker'));
  const user = { userId: ulid() };
  const lesson = { ...user, lessonId: ulid() };
  const group = { ...user, kind: GroupKind.TOOL, name: 'shell' };
  const calls = {
    listLessons: () => h.listLessons({ ...user, groupBy: 0, includeArchived: false }, worker),
    getLesson: () => h.getLesson(lesson, worker),
    pinLesson: () => h.pinLesson({ ...lesson, pinned: true }, worker),
    updateLesson: () => h.updateLesson({ ...lesson, expectedVersion: 1, userText: 'x' }, worker),
    deleteLesson: () => h.deleteLesson(lesson, worker),
    pauseGroup: () => h.pauseGroup(group, worker),
    deleteGroup: () => h.deleteGroup(group, worker),
    getModes: () => h.getModes(user, worker),
    setMode: () => h.setMode({ ...user, mode: BrainMode.ON }, worker),
    startOver: () => h.startOver({ ...user, confirmClearDeleted: true }, worker),
    stats: () => h.stats(user, worker),
  };

  it.each(Object.entries(calls))('%s refuses a non-platform-api peer', async (_name, call) => {
    expect(await codeOf(call())).toBe(Code.PermissionDenied);
  });

  it('lets platform-api through to validation', async () => {
    const bad = { ...lesson, expectedVersion: 1, userText: '  ' };
    expect(await codeOf(h.updateLesson(bad, platform))).toBe(Code.InvalidArgument);
    const long = { ...bad, userText: 'x'.repeat(MAX_USER_TEXT_CHARS + 1) };
    expect(MAX_USER_TEXT_CHARS).toBe(1000);
    expect(await codeOf(h.updateLesson(long, platform))).toBe(Code.InvalidArgument);
    const unset = { ...user, mode: BrainMode.UNSPECIFIED };
    expect(await codeOf(h.setMode(unset, platform))).toBe(Code.InvalidArgument);
  });
});

interface Seed {
  tool?: string;
  program?: string | null;
  state?: string;
  kind?: string;
  fix?: object;
  clean?: boolean;
  tasks?: string[];
  worked?: number;
}

describe.skipIf(databaseUrl === undefined)('BrainAdmin (requires DATABASE_URL)', () => {
  const pool = createPool(databaseUrl ?? '');
  const h = createBrainAdminHandlers(pool, logger);
  const users: string[] = [];
  const newUser = (): string => {
    users.push(ulid());
    return users.at(-1)!;
  };
  const asWriter = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(pool, user, async (c) => {
      await c.query('SET LOCAL ROLE brain_writer');
      return fn(c);
    });
  const rows = (user: string, sql: string, params: unknown[] = []) =>
    asWriter(user, async (c) => (await c.query(sql, params)).rows);
  const list = (userId: string, groupBy = GroupKind.TOOL, includeArchived = false) =>
    h.listLessons({ userId, groupBy, includeArchived }, platform);
  const get = (userId: string, lessonId: string) => h.getLesson({ userId, lessonId }, platform);
  const del = (userId: string, lessonId: string) => h.deleteLesson({ userId, lessonId }, platform);

  async function seedLesson(user: string, s: Seed = {}): Promise<string> {
    const id = ulid();
    const program = s.program === null ? undefined : (s.program ?? 'git');
    const shape: CallShape = { tool: s.tool ?? 'shell', program, names: [id] };
    await asWriter(user, async (c) => {
      await c.query(
        `INSERT INTO brain.lesson (id, user_id, tool, program, shape_key, error_class, kind, fix,
           state, worked, clean_evidence) VALUES ($1, $2, $3, $4, $5, 'exit:1', $6, $7, $8, $9, $10)`,
        [
          ...[id, user, shape.tool, program ?? null, keyAt(shape, 'shape')],
          ...[s.kind ?? 'fix', JSON.stringify(s.fix ?? { added: ['c'] }), s.state ?? 'active'],
          ...[s.worked ?? 0, s.clean ?? false],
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

  async function serve(user: string, lessonId: string, matched: boolean | null): Promise<void> {
    await asWriter(user, (c) =>
      c.query(
        `INSERT INTO brain.served (id, user_id, agent_id, task_id, lesson_id, stage, mode,
           matched_own_recovery) VALUES ($1, $2, $3, $4, $5, 'after_error', 'shadow', $6)`,
        [ulid(), user, ulid(), ulid(), lessonId, matched],
      ),
    );
  }

  afterAll(async () => {
    for (const user of users) {
      await asWriter(user, async (c) => {
        for (const t of TABLES) await c.query(`DELETE FROM brain.${t}`);
      });
    }
    await pool.end();
  });

  it('lists lessons grouped by tool or program with totals, hiding archived by default', async () => {
    const user = newUser();
    const t1 = ulid();
    const git = await seedLesson(user, { tasks: [t1, t1, ulid()], worked: 2, clean: true });
    await seedLesson(user, { worked: 3 });
    const bare = await seedLesson(user, { tool: 'browser', program: null, worked: 1 });
    const archived = await seedLesson(user, { state: 'archived' });
    const byTool = await list(user);
    expect(byTool.lessons.map((l) => l.id)).not.toContain(archived);
    expect(byTool.groups).toEqual(
      [
        { group: { kind: GroupKind.TOOL, name: 'browser' }, lessonCount: 1, worked: 1, failed: 0 },
        { group: { kind: GroupKind.TOOL, name: 'shell' }, lessonCount: 2, worked: 5, failed: 0 },
      ].map((g) => ({ ...g, paused: false })),
    );
    const lesson = byTool.lessons.find((l) => l.id === git);
    expect(lesson).toMatchObject({ state: 'active', pinned: false, version: 1, worked: 2 });
    expect(lesson?.provenance).toMatchObject({
      taskCount: 2,
      cleanEvidence: true,
      taintOnly: false,
    });
    expect(lesson?.template).toMatch(/^When git \(.+\) fails with exit:1, add c\.$/);
    const byProgram = await list(user, GroupKind.PROGRAM, true);
    expect(byProgram.lessons.map((l) => l.id)).toContain(archived);
    expect(byProgram.groups.map((g) => [g.group.kind, g.group.name, g.lessonCount])).toEqual([
      [GroupKind.TOOL, 'browser', 1],
      [GroupKind.PROGRAM, 'git', 3],
    ]);
    expect(byProgram.lessons.find((l) => l.id === bare)?.provenance.taintOnly).toBe(false);
  });

  it('gets a lesson with its evidence tasks; another tenant gets NotFound everywhere', async () => {
    const [owner, other] = [newUser(), newUser()];
    const tasks = [ulid(), ulid()].sort();
    const id = await seedLesson(owner, { tasks });
    const got = await get(owner, id);
    expect(got.taskIds).toEqual(tasks);
    expect(got.lesson.provenance).toMatchObject({ taskCount: 2, taintOnly: true });
    const theirs = { userId: other, lessonId: id };
    for (const call of [
      () => h.getLesson(theirs, platform),
      () => h.pinLesson({ ...theirs, pinned: true }, platform),
      () => h.updateLesson({ ...theirs, expectedVersion: 1, userText: 'hijack' }, platform),
      () => h.deleteLesson(theirs, platform),
    ]) {
      expect(await codeOf(call())).toBe(Code.NotFound);
    }
    expect((await h.getLesson({ userId: owner, lessonId: id }, platform)).lesson.version).toBe(1);
  });

  it('pins and unpins, bumping the version', async () => {
    const user = newUser();
    const id = await seedLesson(user);
    const pin = (pinned: boolean) => h.pinLesson({ userId: user, lessonId: id, pinned }, platform);
    expect(await pin(true)).toMatchObject({ pinned: true, version: 2 });
    expect(await pin(false)).toMatchObject({ pinned: false, version: 3 });
  });

  it('edits the text: pins, bumps the version, and refuses a stale version', async () => {
    const user = newUser();
    const id = await seedLesson(user);
    const req = { userId: user, lessonId: id, expectedVersion: 1, userText: 'Pass -c first.' };
    const edited = await h.updateLesson(req, platform);
    expect(edited).toMatchObject({ pinned: true, version: 2, template: 'Pass -c first.' });
    const stale = await h
      .updateLesson({ ...req, userText: 'stale' }, platform)
      .catch((e: unknown) => ConnectError.from(e));
    expect(stale).toMatchObject({ code: Code.Aborted, rawMessage: 'version_conflict' });
    const sql = 'SELECT user_text, version FROM brain.lesson WHERE id = $1';
    const [row] = await rows(user, sql, [id]);
    expect(row).toEqual({ user_text: 'Pass -c first.', version: 2 });
  });

  it('pauses a group persistently, toggles it back keeping the row, and keeps the lessons', async () => {
    const [user, other] = [newUser(), newUser()];
    const git = await seedLesson(user);
    const browser = await seedLesson(user, { tool: 'browser', program: null });
    const group = { userId: user, kind: GroupKind.PROGRAM, name: 'git' };
    const curl = { userId: user, kind: GroupKind.TOOL, name: 'curl' };
    // A group is listed as name, lesson count, worked, failed and its own paused flag.
    const groups = async (by: GroupKind) =>
      (await list(user, by)).groups.map((g) =>
        [g.group.name, g.lessonCount, g.worked, g.failed, g.paused].join(' '),
      );
    const pauses = (u: string) =>
      rows(u, 'SELECT kind, name, paused, learn_from FROM brain.paused_group');
    const row = { kind: 'program', name: 'git' };
    expect(await h.pauseGroup(group, platform)).toEqual({ paused: true });
    expect(await pauses(user)).toEqual([{ ...row, paused: true, learn_from: null }]);
    expect((await list(user)).lessons.map((l) => [l.id, l.paused, l.state, l.version])).toEqual([
      [browser, false, 'active', 1],
      [git, true, 'active', 1],
    ]);
    // The shell tool group holds a lesson of the paused git program but is not paused itself;
    // the paused curl tool has no lessons and is still listed, by tool only.
    await h.pauseGroup(curl, platform);
    expect(await groups(GroupKind.TOOL)).toEqual([
      'browser 1 0 0 false',
      'curl 0 0 0 true',
      'shell 1 0 0 false',
    ]);
    expect(await groups(GroupKind.PROGRAM)).toEqual(['browser 1 0 0 false', 'git 1 0 0 true']);
    await seedLesson(other);
    expect(await pauses(other)).toEqual([]);
    expect((await list(other)).lessons.map((l) => l.paused)).toEqual([false]);
    expect(await h.pauseGroup({ ...group, userId: other }, platform)).toEqual({ paused: true });
    expect(await h.pauseGroup(group, platform)).toEqual({ paused: false });
    expect(await h.pauseGroup(curl, platform)).toEqual({ paused: false });
    expect((await pauses(user)).find((r) => r['name'] === 'git')).toEqual({
      ...row,
      paused: false,
      learn_from: expect.any(Date),
    });
    expect(await pauses(other)).toHaveLength(1);
    expect((await list(user)).lessons.map((l) => l.paused)).toEqual([false, false]);
    expect(await groups(GroupKind.TOOL)).toEqual(['browser 1 0 0 false', 'shell 1 0 0 false']);
    expect(await h.pauseGroup(group, platform)).toEqual({ paused: true });
    expect((await pauses(user)).find((r) => r['name'] === 'git')).toMatchObject({
      paused: true,
      learn_from: null,
    });
  });

  it('deletes a group: tombstones its lessons and clears its pause', async () => {
    const user = newUser();
    const browser = await seedLesson(user, { tool: 'browser', program: null });
    const group = { userId: user, kind: GroupKind.TOOL, name: 'browser' };
    await h.pauseGroup(group, platform);
    expect(await h.deleteGroup(group, platform)).toEqual({ paused: false });
    expect(await rows(user, 'SELECT * FROM brain.paused_group')).toEqual([]);
    expect(await codeOf(get(user, browser))).toBe(Code.NotFound);
    const [row] = await rows(user, 'SELECT deleted_at FROM brain.lesson WHERE id = $1', [browser]);
    expect(row?.['deleted_at']).toBeInstanceOf(Date);
  });

  it('gets and sets the default and per-agent modes', async () => {
    const [user, agent] = [newUser(), ulid()];
    expect((await h.getModes({ userId: user }, platform)).settings).toEqual([]);
    await h.setMode({ userId: user, mode: BrainMode.SHADOW }, platform);
    await h.setMode({ userId: user, agentId: agent, mode: BrainMode.OFF }, platform);
    await h.setMode({ userId: user, mode: BrainMode.ON }, platform);
    expect((await h.getModes({ userId: user }, platform)).settings).toEqual([
      { mode: BrainMode.ON },
      { agentId: agent, mode: BrainMode.OFF },
    ]);
  });

  it('counts lessons by state and served lessons; the rate is absent until scored', async () => {
    const user = newUser();
    const a = await seedLesson(user, { state: 'candidate' });
    await seedLesson(user, { state: 'strong' });
    await del(user, await seedLesson(user));
    await serve(user, a, null);
    const before = await h.stats({ userId: user }, platform);
    expect(before).toEqual({
      lessonsByState: { candidate: 1, active: 0, strong: 1, archived: 0, deleted: 1 },
      shadowWouldHaveServed: 1,
      recoveriesScored: 0,
      matchedOwnRecovery: 0,
    });
    expect(before.matchedOwnRecoveryRate).toBeUndefined();
    for (const matched of [true, false, true, true]) await serve(user, a, matched);
    const after = await h.stats({ userId: user }, platform);
    expect(after).toMatchObject({
      recoveriesScored: 4,
      matchedOwnRecovery: 3,
      matchedOwnRecoveryRate: 0.75,
    });
  });

  it('starts over keeping tombstones and pauses, and clears tombstones only when confirmed', async () => {
    const user = newUser();
    await h.pauseGroup({ userId: user, kind: GroupKind.TOOL, name: 'browser' }, platform);
    const kept = await seedLesson(user, { tasks: [ulid()] });
    const gone = await seedLesson(user);
    await del(user, gone);
    await serve(user, kept, true);
    await asWriter(user, (c) =>
      c.query(
        `INSERT INTO brain.base_rate (user_id, key_level, key, window_start) VALUES ($1, 'tool', 'shell', now())`,
        [user],
      ),
    );
    await h.startOver({ userId: user, confirmClearDeleted: false }, platform);
    const ids = async () => (await rows(user, 'SELECT id FROM brain.lesson')).map((r) => r['id']);
    expect(await ids()).toEqual([gone]);
    for (const t of ['served', 'base_rate', 'lesson_evidence']) {
      expect(await rows(user, `SELECT * FROM brain.${t}`), t).toEqual([]);
    }
    const [state] = await rows(user, 'SELECT learn_from FROM brain.job_state');
    expect(state?.['learn_from']).toBeInstanceOf(Date);
    await h.startOver({ userId: user, confirmClearDeleted: true }, platform);
    expect(await ids()).toEqual([]);
    expect(await rows(user, 'SELECT name, paused FROM brain.paused_group')).toEqual([
      { name: 'browser', paused: true },
    ]);
  });

  it('tombstones a deleted lesson that the brain job never learns again', async () => {
    const [user, agent] = [newUser(), ulid()];
    const at = (day: number, hour: number) => NOW.getTime() - day * DAY_MS + hour * HOUR_MS;
    const usual = ulid();
    const calls = Array.from({ length: 10 }, (_, i) => ({
      task: usual,
      names: ['url'],
      ok: true,
      t: at(10, i),
    }));
    for (const day of [5, 4]) {
      const task = ulid();
      calls.push({ task, names: ['url'], ok: false, t: at(day, 0) });
      calls.push({ task, names: ['c', 'url'], ok: true, t: at(day, 1) });
    }
    await withUserContext(pool, user, async (c) => {
      for (const call of calls) {
        const payload = {
          ...{ taskId: call.task, agentId: agent, callShape: { ...FAIL, names: call.names } },
          ...{
            status: call.ok ? 'ok' : 'error',
            errorClass: call.ok ? 'ok' : 'exit:128',
            taint: [],
          },
        };
        await c.query(EVENT_SQL, [ulid(call.t), agent, call.task, payload, new Date(call.t), user]);
      }
    });
    await h.setMode({ userId: user, mode: BrainMode.SHADOW }, platform);
    const job = () => runBrainJob(pool, { logger, now: () => NOW });
    await job();
    const fixIds = await rows(user, "SELECT id FROM brain.lesson WHERE kind = 'fix'");
    const fix = fixIds[0]?.['id'] as string;
    expect(fix).toBeDefined();
    await del(user, fix);
    expect(await codeOf(del(user, fix))).toBe(Code.NotFound);
    await job();
    const fixes = await rows(user, "SELECT id, deleted_at FROM brain.lesson WHERE kind = 'fix'");
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({ id: fix, deleted_at: expect.any(Date) });
    const listed = await list(user, GroupKind.TOOL, true);
    expect(listed.lessons.map((l) => l.id)).not.toContain(fix);
  });
});
