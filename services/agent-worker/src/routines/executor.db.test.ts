import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { MAX_ROUTINES_PER_USER, withUserContext } from '@magnet/db';
import { executeRoutines, ROUTINES_UNATTENDED_TEXT } from './executor.js';
import type { RoutinesCall, RoutinesOutcome } from './executor.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const ROW_SQL = 'SELECT prompt_author, enabled FROM scheduling.routine WHERE id = $1';
const COUNT_SQL = 'SELECT count(*)::int AS n FROM scheduling.routine WHERE agent_id = $1';
const NEW_ROUTINE = { name: 'Digest', cron: '0 9 * * *', timezone: 'UTC', prompt: 'summarise' };

describe.skipIf(!process.env['DATABASE_URL'])('executeRoutines (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  // The worker's own role cannot touch scheduling.routine; the executor switches role itself.
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  afterAll(async () => {
    await Promise.all([worker.end(), admin.end()]);
  });

  /** A fresh user owning agents `a` (the caller) and `other`. */
  async function seed() {
    const [userId, a, other] = [ulid(), ulid(), ulid()] as const;
    await withUserContext(admin, userId, async (c) => {
      await c.query(USER_SQL, [userId, `rt-${userId}`]);
      await c.query(AGENT_SQL, [a, userId]);
      await c.query(AGENT_SQL, [other, userId]);
    });
    const run = (
      action: string,
      input: Record<string, unknown> = {},
      over: Partial<RoutinesCall> = {},
    ): Promise<RoutinesOutcome> =>
      executeRoutines({
        ...{ pool: worker, userId, agentId: a, unattended: false },
        ...{ requestId: ulid(), action, input, ...over },
      });
    const row = (id: string) =>
      withUserContext(admin, userId, async (c) => (await c.query(ROW_SQL, [id])).rows[0]);
    const count = (agentId: string) =>
      withUserContext(
        admin,
        userId,
        async (c) => (await c.query<{ n: number }>(COUNT_SQL, [agentId])).rows[0]?.n,
      );
    return { userId, a, other, run, row, count };
  }

  const routineOf = (o: RoutinesOutcome) => {
    if (!o.ok) throw new Error(`expected ok, got ${o.text}`);
    return (o.result as { routine: { id: string; enabled: boolean; prompt: string } }).routine;
  };

  it('creates, lists, updates, pauses, resumes and deletes its own routines', async () => {
    const s = await seed();
    const created = routineOf(await s.run('create', NEW_ROUTINE));
    expect(await s.row(created.id)).toEqual({ prompt_author: `agent:${s.a}`, enabled: true });

    const listed = await s.run('list');
    expect(listed).toEqual({
      ok: true,
      result: {
        routines: [
          {
            ...{ id: created.id, name: 'Digest', cron: '0 9 * * *', timezone: 'UTC' },
            ...{ enabled: true, next_fire_at: expect.any(String) as unknown, prompt: 'summarise' },
          },
        ],
      },
    });

    const updated = routineOf(await s.run('update', { routine_id: created.id, prompt: 'new' }));
    expect(updated.prompt).toBe('new');
    expect(routineOf(await s.run('pause', { routine_id: created.id })).enabled).toBe(false);
    expect(await s.row(created.id)).toEqual({ prompt_author: `agent:${s.a}`, enabled: false });
    expect(routineOf(await s.run('resume', { routine_id: created.id })).enabled).toBe(true);

    expect(await s.run('delete', { routine_id: created.id })).toEqual({
      ok: true,
      result: { deleted: created.id },
    });
    expect(await s.count(s.a)).toBe(0);
  });

  it("treats another agent's routine as not found and never lists it", async () => {
    const s = await seed();
    const theirs = routineOf(await s.run('create', NEW_ROUTINE, { agentId: s.other }));
    const missing = { ok: false, text: 'not_found: routine not found' };
    for (const action of ['update', 'pause', 'resume', 'delete']) {
      const input = { routine_id: theirs.id, ...(action === 'update' ? { name: 'x' } : {}) };
      expect(await s.run(action, input)).toEqual(missing);
    }
    expect(await s.run('list')).toEqual({ ok: true, result: { routines: [] } });
    expect(await s.count(s.other)).toBe(1);
  });

  it('returns the same routine for a retried create with the same request id', async () => {
    const s = await seed();
    const requestId = ulid();
    const first = routineOf(await s.run('create', NEW_ROUTINE, { requestId }));
    const again = routineOf(await s.run('create', NEW_ROUTINE, { requestId }));
    expect(again.id).toBe(first.id);
    expect(await s.count(s.a)).toBe(1);
  });

  it('refuses create and resume in an unattended run, and still runs the rest', async () => {
    const s = await seed();
    const id = routineOf(await s.run('create', NEW_ROUTINE)).id;
    const unattended = { unattended: true };
    const refused = { ok: false, text: ROUTINES_UNATTENDED_TEXT };
    expect(await s.run('create', NEW_ROUTINE, unattended)).toEqual(refused);
    expect(await s.run('resume', { routine_id: id }, unattended)).toEqual(refused);
    expect(routineOf(await s.run('pause', { routine_id: id }, unattended)).enabled).toBe(false);
    expect(await s.count(s.a)).toBe(1);
  });

  it('returns the cap error text once the user owns the maximum', async () => {
    const s = await seed();
    for (let i = 0; i < MAX_ROUTINES_PER_USER; i++) routineOf(await s.run('create', NEW_ROUTINE));
    expect(await s.run('create', NEW_ROUTINE)).toEqual({
      ok: false,
      text: `limit: at most ${String(MAX_ROUTINES_PER_USER)} routines per user`,
    });
  });

  it('maps an invalid field to an invalid tool error', async () => {
    const s = await seed();
    expect(await s.run('create', { ...NEW_ROUTINE, timezone: 'Mars/Base' })).toEqual({
      ok: false,
      text: 'invalid: invalid timezone',
    });
  });
});
