import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { A, B, asTenant, dbUrl, fixture, inTx } from './__fixtures__/db.js';
import {
  MAX_ROUTINES_PER_USER,
  RoutineStoreError,
  createRoutine,
  deleteRoutine,
  listRoutines,
  updateRoutine,
  type CreateRoutineInput,
} from './routines-store.js';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const AUTHOR_SQL = 'SELECT prompt_author FROM scheduling.routine WHERE id = $1';
const LOCK_PROBE_SQL = 'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS got';

const a1 = fixture('A1');
const a2 = fixture('A2');
const b1 = fixture('B1');
const agentAuthor = `agent:${a1}` as const;

const asStore = (c: pg.Client): pg.PoolClient => c as unknown as pg.PoolClient;

/** Seed user A with agents a1 and a2, user B with agent b1, and enter A's context. */
async function seed(c: pg.Client): Promise<pg.PoolClient> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `rs-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  await c.query(AGENT_SQL, [a2, A]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `rs-${B}`]);
  await c.query(AGENT_SQL, [b1, B]);
  await asTenant(c, A);
  return asStore(c);
}

const input = (over: Partial<CreateRoutineInput> = {}): CreateRoutineInput => ({
  userId: A,
  agentId: a1,
  name: 'Digest',
  kind: 'schedule',
  cron: '0 9 * * *',
  timezone: 'UTC',
  eventFilter: null,
  prompt: 'summarise',
  enabled: true,
  promptAuthor: 'user',
  ...over,
});

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof RoutineStoreError) return err.code;
    throw err;
  }
  return 'ok';
}

describe.skipIf(!dbUrl)('routines store (integration)', () => {
  it('creates, lists and returns next_fire_at and the author', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      const made = await createRoutine(s, input({ promptAuthor: agentAuthor }));
      expect(made.next_fire_at).not.toBeNull();
      expect(made.version).toBeGreaterThan(0);
      const rows = await c.query(AUTHOR_SQL, [made.id]);
      expect(rows.rows[0].prompt_author).toBe(agentAuthor);
      const listed = await listRoutines(s, { userId: A, agentId: a1 });
      expect(listed.map((r) => r.id)).toEqual([made.id]);
    });
  });

  it('rejects an invalid cron or timezone before touching the table', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      expect(await codeOf(createRoutine(s, input({ cron: 'nope' })))).toBe('invalid');
      expect(await codeOf(createRoutine(s, input({ timezone: 'Mars/Base' })))).toBe('invalid');
      expect(await listRoutines(s, { userId: A })).toEqual([]);
    });
  });

  it('refuses the create past the per-user cap with the platform-api text', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      for (let i = 0; i < MAX_ROUTINES_PER_USER; i += 1) {
        await createRoutine(s, input({ name: `r${String(i)}`, agentId: i % 2 === 0 ? a1 : a2 }));
      }
      const err = await createRoutine(s, input()).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'limit', message: 'at most 20 routines per user' });
    });
  });

  it('holds the per-user advisory lock for the rest of the transaction', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      await createRoutine(s, input());
      const other = new pg.Client({ connectionString: dbUrl });
      await other.connect();
      try {
        const probe = await other.query<{ got: boolean }>(LOCK_PROBE_SQL, [A]);
        expect(probe.rows[0]?.got).toBe(false);
      } finally {
        await other.end();
      }
    });
  });

  it('returns the first routine for a repeated request id, even at the cap', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      const requestId = fixture('RQ1');
      const first = await createRoutine(s, input({ requestId }));
      const again = await createRoutine(s, input({ requestId, name: 'changed' }));
      expect(again).toEqual(first);
      for (let i = 1; i < MAX_ROUTINES_PER_USER; i += 1) {
        await createRoutine(s, input({ name: `r${String(i)}` }));
      }
      expect(await createRoutine(s, input({ requestId }))).toEqual(first);
      expect(await listRoutines(s, { userId: A })).toHaveLength(MAX_ROUTINES_PER_USER);
    });
  });

  it('refuses a request id already used by another agent', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      const requestId = fixture('RQ2');
      await createRoutine(s, input({ requestId }));
      expect(await codeOf(createRoutine(s, input({ requestId, agentId: a2 })))).toBe('conflict');
    });
  });

  it('refuses a create for an agent the user does not own', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      expect(await codeOf(createRoutine(s, input({ agentId: b1 })))).toBe('not_found');
    });
  });

  it('scopes list, update and delete to the agent: another agent routine is not_found', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      const mine = await createRoutine(s, input({ agentId: a1 }));
      const theirs = await createRoutine(s, input({ agentId: a2, name: 'other' }));
      const listed = await listRoutines(s, { userId: A, agentId: a1 });
      expect(listed.map((r) => r.id)).toEqual([mine.id]);
      const scope = { userId: A, agentId: a1, routineId: theirs.id };
      expect(
        await codeOf(updateRoutine(s, { ...scope, patch: { name: 'x' }, promptAuthor: 'user' })),
      ).toBe('not_found');
      expect(await codeOf(deleteRoutine(s, scope))).toBe('not_found');
      expect(await listRoutines(s, { userId: A, agentId: a2 })).toHaveLength(1);
    });
  });

  it('updates fields, sets the author only when the prompt changes, and honours expectedVersion', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      const made = await createRoutine(s, input({ promptAuthor: agentAuthor }));
      const base = { userId: A, routineId: made.id };
      const renamed = await updateRoutine(s, {
        ...base,
        patch: { name: 'New' },
        promptAuthor: 'user',
      });
      expect(renamed.name).toBe('New');
      expect((await c.query(AUTHOR_SQL, [made.id])).rows[0].prompt_author).toBe(agentAuthor);
      const stale = { ...base, patch: { enabled: false }, promptAuthor: 'user' as const };
      expect(
        await codeOf(updateRoutine(s, { ...stale, expectedVersion: renamed.version + 1 })),
      ).toBe('conflict');
      const paused = await updateRoutine(s, { ...stale, expectedVersion: renamed.version });
      expect(paused.next_fire_at).toBeNull();
      await updateRoutine(s, { ...base, patch: { prompt: 'by user' }, promptAuthor: 'user' });
      expect((await c.query(AUTHOR_SQL, [made.id])).rows[0].prompt_author).toBe('user');
    });
  });

  it('validates an update and rejects an empty patch', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      const made = await createRoutine(s, input());
      const base = { userId: A, routineId: made.id, promptAuthor: 'user' as const };
      expect(await codeOf(updateRoutine(s, { ...base, patch: { cron: 'bad' } }))).toBe('invalid');
      expect(await codeOf(updateRoutine(s, { ...base, patch: { timezone: 'Mars/Base' } }))).toBe(
        'invalid',
      );
      expect(await codeOf(updateRoutine(s, { ...base, patch: {} }))).toBe('invalid');
    });
  });

  it('deletes a routine and reports a second delete as not_found', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      const made = await createRoutine(s, input());
      await deleteRoutine(s, { userId: A, routineId: made.id });
      expect(await codeOf(deleteRoutine(s, { userId: A, routineId: made.id }))).toBe('not_found');
    });
  });
});
