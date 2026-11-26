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
const PAUSED_BY_SQL = 'SELECT paused_by FROM scheduling.routine WHERE id = $1';
const LOCK_PROBE_SQL = 'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS got';
const ROOM_SQL = `INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, 'Room')`;
const MEMBER_SQL =
  'INSERT INTO runtime.room_member (room_id, user_id, agent_id) VALUES ($1, $2, $3)';
const RAW_ROUTINE_SQL = `INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, prompt)
  VALUES ($1, $2, $3, 'old', 'schedule', '0 9 * * *', 'p')`;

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

const roomA = fixture('RA');
const roomEmpty = fixture('RE');
const roomB = fixture('RB');
const roomArchived = fixture('RR');

/**
 * Seed as {@link seed}, plus A's room with a1 in it, A's room without a1 and B's room with b1, then
 * act as platform_api_routines (the role platform-api writes routines with) in A's context.
 */
async function seedRooms(c: pg.Client): Promise<pg.PoolClient> {
  await seed(c);
  await c.query(ROOM_SQL, [roomA, A]);
  await c.query(MEMBER_SQL, [roomA, A, a1]);
  await c.query(ROOM_SQL, [roomEmpty, A]);
  await c.query(ROOM_SQL, [roomArchived, A]);
  await c.query(MEMBER_SQL, [roomArchived, A, a1]);
  await c.query('UPDATE runtime.room SET archived_at = now() WHERE id = $1', [roomArchived]);
  await asTenant(c, B);
  await c.query(ROOM_SQL, [roomB, B]);
  await c.query(MEMBER_SQL, [roomB, B, b1]);
  await asTenant(c, A);
  await c.query('SET LOCAL ROLE platform_api_routines');
  return asStore(c);
}

async function fieldOf(p: Promise<unknown>): Promise<string | undefined> {
  const err = await p.catch((e: unknown) => e);
  if (err instanceof RoutineStoreError && err.code === 'invalid') return err.detail.field;
  throw new Error(`expected an invalid RoutineStoreError, got ${String(err)}`);
}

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
      expect(made).toMatchObject({ delivery: 'chat', delivery_room_id: null });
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

  describe('who paused a routine (#544)', () => {
    const pausedBy = async (c: pg.Client, id: string): Promise<unknown> =>
      (await c.query(PAUSED_BY_SQL, [id])).rows[0].paused_by;

    it('records the pauser, keeps it while paused and clears it on resume', async () => {
      await inTx(async (c) => {
        const s = await seed(c);
        const made = await createRoutine(s, input());
        const base = { userId: A, routineId: made.id };
        expect(await pausedBy(c, made.id)).toBeNull();
        await updateRoutine(s, { ...base, patch: { enabled: false }, promptAuthor: 'user' });
        expect(await pausedBy(c, made.id)).toBe('user');
        // a later edit by an agent does not take over the pause
        await updateRoutine(s, { ...base, patch: { name: 'x' }, promptAuthor: agentAuthor });
        expect(await pausedBy(c, made.id)).toBe('user');
        await updateRoutine(s, { ...base, patch: { enabled: true }, promptAuthor: 'user' });
        expect(await pausedBy(c, made.id)).toBeNull();
        await updateRoutine(s, { ...base, patch: { enabled: false }, promptAuthor: agentAuthor });
        expect(await pausedBy(c, made.id)).toBe(agentAuthor);
        // the user pausing it again takes over an agent's pause; an agent never takes over the user's
        const off = { ...base, patch: { enabled: false } };
        await updateRoutine(s, { ...off, promptAuthor: 'user' });
        expect(await pausedBy(c, made.id)).toBe('user');
        await updateRoutine(s, { ...off, promptAuthor: agentAuthor });
        expect(await pausedBy(c, made.id)).toBe('user');
        await c.query('UPDATE scheduling.routine SET paused_by = $2 WHERE id = $1', [
          made.id,
          agentAuthor,
        ]);
        await updateRoutine(s, { ...off, promptAuthor: 'user' });
        expect(await pausedBy(c, made.id)).toBe('user');
      });
    });

    it('records the author of a routine created off', async () => {
      await inTx(async (c) => {
        const s = await seed(c);
        const off = await createRoutine(s, input({ enabled: false, promptAuthor: agentAuthor }));
        expect(await pausedBy(c, off.id)).toBe(agentAuthor);
        const on = await createRoutine(s, input());
        expect(await pausedBy(c, on.id)).toBeNull();
      });
    });

    it('an unattended run cannot resume a routine a user paused, nor one with no pauser', async () => {
      await inTx(async (c) => {
        const s = await seed(c);
        const made = await createRoutine(s, input());
        const base = { userId: A, routineId: made.id, patch: { enabled: true } };
        const resume = { ...base, promptAuthor: agentAuthor, unattended: true };
        await updateRoutine(s, { ...base, patch: { enabled: false }, promptAuthor: 'user' });
        expect(await codeOf(updateRoutine(s, resume))).toBe('paused_by_user');
        expect(
          (await c.query('SELECT enabled FROM scheduling.routine WHERE id = $1', [made.id])).rows[0]
            .enabled,
        ).toBe(false);
        // paused before the column existed: the pauser is unknown, so it counts as the user's
        await c.query('UPDATE scheduling.routine SET paused_by = NULL WHERE id = $1', [made.id]);
        expect(await codeOf(updateRoutine(s, resume))).toBe('paused_by_user');
        // the user can resume it, and an attended agent run too
        const back = await updateRoutine(s, { ...base, promptAuthor: 'user' });
        expect(back.enabled).toBe(true);
      });
    });

    it('an unattended run may resume a routine an agent paused, and resume an enabled one', async () => {
      await inTx(async (c) => {
        const s = await seed(c);
        const made = await createRoutine(s, input());
        const base = { userId: A, routineId: made.id, promptAuthor: agentAuthor };
        const resume = { ...base, patch: { enabled: true }, unattended: true };
        expect((await updateRoutine(s, resume)).enabled).toBe(true);
        await updateRoutine(s, { ...base, patch: { enabled: false }, unattended: true });
        expect(await pausedBy(c, made.id)).toBe(agentAuthor);
        expect((await updateRoutine(s, resume)).enabled).toBe(true);
        expect(await pausedBy(c, made.id)).toBeNull();
      });
    });

    it('an attended agent run may resume a routine the user paused', async () => {
      await inTx(async (c) => {
        const s = await seed(c);
        const made = await createRoutine(s, input());
        const base = { userId: A, routineId: made.id, promptAuthor: agentAuthor };
        await updateRoutine(s, { ...base, patch: { enabled: false }, promptAuthor: 'user' });
        const resumed = await updateRoutine(s, { ...base, patch: { enabled: true } });
        expect(resumed.enabled).toBe(true);
      });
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

  it('reads delivery chat for a routine stored without one', async () => {
    await inTx(async (c) => {
      const s = await seed(c);
      await c.query(RAW_ROUTINE_SQL, [fixture('R0'), A, a1]);
      const [old] = await listRoutines(s, { userId: A });
      expect(old).toMatchObject({ delivery: 'chat', delivery_room_id: null });
    });
  });

  it("creates a room delivery only for the user's room with the agent in it", async () => {
    await inTx(async (c) => {
      const s = await seedRooms(c);
      const room = { delivery: 'room' as const, deliveryRoomId: roomA };
      const made = await createRoutine(s, input(room));
      expect(made).toMatchObject({ delivery: 'room', delivery_room_id: roomA });
      for (const deliveryRoomId of [roomEmpty, roomB, roomArchived, fixture('RN'), null]) {
        const bad = input({ delivery: 'room', deliveryRoomId });
        expect(await fieldOf(createRoutine(s, bad))).toBe('delivery_room_id');
      }
      const runs = await createRoutine(s, input({ delivery: 'runs', deliveryRoomId: roomA }));
      expect(runs).toMatchObject({ delivery: 'runs', delivery_room_id: null });
    });
  });

  it('updates delivery on the merged row and clears the room when leaving room delivery', async () => {
    await inTx(async (c) => {
      const s = await seedRooms(c);
      const made = await createRoutine(s, input());
      const base = { userId: A, routineId: made.id, promptAuthor: 'user' as const };
      expect(await fieldOf(updateRoutine(s, { ...base, patch: { delivery: 'room' } }))).toBe(
        'delivery_room_id',
      );
      const toB = { delivery: 'room' as const, deliveryRoomId: roomB };
      expect(await fieldOf(updateRoutine(s, { ...base, patch: toB }))).toBe('delivery_room_id');
      const toArchived = { delivery: 'room' as const, deliveryRoomId: roomArchived };
      expect(await fieldOf(updateRoutine(s, { ...base, patch: toArchived }))).toBe(
        'delivery_room_id',
      );
      const inRoom = await updateRoutine(s, {
        ...base,
        patch: { delivery: 'room', deliveryRoomId: roomA },
      });
      expect(inRoom).toMatchObject({ delivery: 'room', delivery_room_id: roomA });
      const again = await updateRoutine(s, { ...base, patch: { delivery: 'room' } });
      expect(again).toMatchObject({ delivery: 'room', delivery_room_id: roomA });
      const runs = await updateRoutine(s, { ...base, patch: { delivery: 'runs' } });
      expect(runs).toMatchObject({ delivery: 'runs', delivery_room_id: null });
      const kept = await updateRoutine(s, { ...base, patch: { deliveryRoomId: roomA } });
      expect(kept).toMatchObject({ delivery: 'runs', delivery_room_id: null });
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
