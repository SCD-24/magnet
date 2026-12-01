import pg from 'pg';
import { routineSpecHash } from '@magnet/runtime-contracts';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_CHECK_VIOLATION,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';
import {
  RoutineGrantError,
  getActiveRoutineGrant,
  getRoutineGrantView,
  issueRoutineGrant,
  revokeRoutineGrant,
  type IssueRoutineGrantInput,
} from './routine-grant-store.js';
import { updateRoutine } from './routines-store.js';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const ROUTINE_SQL = `INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, prompt)
  VALUES ($1, $2, $3, 'r', 'schedule', '0 9 * * *', $4)`;
const ROWS_SQL = `SELECT revoked_at, created_at, expires_at FROM scheduling.routine_grant
  WHERE routine_id = $1 ORDER BY id`;
const DB_NOW_SQL = 'SELECT extract(epoch FROM clock_timestamp())::bigint AS now';
const DAY_S = 86_400;
const SKEW_S = 5;

const a1 = fixture('GA');
const b1 = fixture('GB');
const a2 = fixture('GC');
const rA = fixture('RA');
const rB = fixture('RB');
const PROMPT = 'Summarise my inbox';
let specA = '';
let specB = '';
const specOf = (agentId: string, prompt: string): Promise<string> =>
  routineSpecHash({ agent_id: agentId, kind: 'schedule', event_filter: null, prompt });

const asStore = (c: pg.Client): pg.PoolClient => c as unknown as pg.PoolClient;

/** Seed user A with a routine and user B with one, then enter A as platform_api_routines. */
async function seed(c: pg.Client): Promise<pg.PoolClient> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `rg-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  await c.query(ROUTINE_SQL, [rA, A, a1, PROMPT]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `rg-${B}`]);
  await c.query(AGENT_SQL, [b1, B]);
  await c.query(ROUTINE_SQL, [rB, B, b1, 'other']);
  await asTenant(c, A);
  await c.query('SET LOCAL ROLE platform_api_routines');
  return asStore(c);
}

const issue = (over: Partial<IssueRoutineGrantInput> = {}): IssueRoutineGrantInput => ({
  userId: A,
  routineId: rA,
  specHash: specA,
  commands: [{ action: 'exec', command: 'ls -la', mode: 'none', ports: [] }],
  hosts: ['example.com'],
  limits: { wall_clock_s: 600, cpu_s: 600, memory_mib: 512, processes: 32 },
  ttlS: DAY_S,
  ...over,
});

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => (e instanceof RoutineGrantError ? e.code : 'other'),
  );
}

describe.skipIf(!dbUrl)('routine grant store (integration, Refs #860)', () => {
  beforeAll(async () => {
    specA = await specOf(a1, PROMPT);
    specB = await specOf(b1, 'other');
  });

  it('sets created_at from the database clock and expires_at from the ttl, never from the caller', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      const before = Number((await c.query<{ now: string }>(DB_NOW_SQL)).rows[0]?.now);
      const g = await issueRoutineGrant(store, issue({ ttlS: 3 * DAY_S }));
      expect(g.created_at).toBeGreaterThanOrEqual(before);
      expect(g.created_at).toBeLessThanOrEqual(before + SKEW_S);
      expect(g.expires_at).toBe(g.created_at + 3 * DAY_S);
      expect(g.spec_hash).toBe(specA);
      expect(await getActiveRoutineGrant(store, A, rA)).toEqual(g);
    });
  });

  it('refuses a ttl over 30 days, a ttl under 1 second, and a grant that breaks the contract', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      const bad = (over: Partial<IssueRoutineGrantInput>): Promise<string | undefined> =>
        codeOf(issueRoutineGrant(store, issue(over)));
      expect(await bad({ ttlS: 30 * DAY_S + 1 })).toBe('invalid');
      expect(await bad({ ttlS: 0 })).toBe('invalid');
      expect(await bad({ ttlS: 1.5 })).toBe('invalid');
      expect(await bad({ hosts: ['*.example.com'] })).toBe('invalid');
      expect(await bad({ commands: [{ action: 'exec_root', command: 'id' } as never] })).toBe(
        'invalid',
      );
      expect(await getActiveRoutineGrant(store, A, rA)).toBeNull();
    });
  });

  it('names the command index and the reason when an entry breaks the contract', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      const ok = { action: 'exec', command: 'ls', mode: 'none', ports: [] };
      const err = await issueRoutineGrant(
        store,
        issue({ commands: [ok, { ...ok, action: 'exec_root' }] as never }),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RoutineGrantError);
      expect((err as RoutineGrantError).field).toBe('commands.1.action');
      expect((err as RoutineGrantError).message).toMatch(/root is never granted/);
    });
  });

  it('refuses a spec hash that is not the stored routine, so an edited routine needs a new look', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      const stale = await specOf(a1, 'an older prompt');
      expect(await codeOf(issueRoutineGrant(store, issue({ specHash: stale })))).toBe(
        'spec_changed',
      );
      // The same prompt under another agent or kind is another spec.
      const otherAgent = await specOf(a2, PROMPT);
      expect(await codeOf(issueRoutineGrant(store, issue({ specHash: otherAgent })))).toBe(
        'spec_changed',
      );
      expect(await getActiveRoutineGrant(store, A, rA)).toBeNull();
    });
  });

  it('keeps one active grant per routine: a new one revokes the old and the history stays', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      await issueRoutineGrant(store, issue());
      const second = await issueRoutineGrant(
        store,
        issue({
          commands: [{ action: 'run_job', command: 'cargo test', mode: 'none', ports: [] }],
        }),
      );
      expect(await getActiveRoutineGrant(store, A, rA)).toEqual(second);
      const rows = await c.query<{ revoked_at: string | null }>(ROWS_SQL, [rA]);
      expect(rows.rows.map((r) => r.revoked_at !== null).sort()).toEqual([false, true]);
    });
  });

  describe('the grant view says where the active grant stands (design-mag review of #1333)', () => {
    it('is null with no grant, for a revoked grant and for another user’s routine', async () => {
      await inTx(async (c) => {
        const store = await seed(c);
        expect(await getRoutineGrantView(store, A, rA)).toBeNull();
        await issueRoutineGrant(store, issue());
        await revokeRoutineGrant(store, A, rA);
        expect(await getRoutineGrantView(store, A, rA)).toBeNull();
        expect(await getRoutineGrantView(store, A, rB)).toBeNull();
      });
    });

    it('is active with the database clock, then spec_changed after a prompt edit', async () => {
      await inTx(async (c) => {
        const store = await seed(c);
        const g = await issueRoutineGrant(store, issue());
        const view = await getRoutineGrantView(store, A, rA);
        expect(view?.grant).toEqual(g);
        expect(view?.state).toBe('active');
        expect(Math.abs((view?.now ?? 0) - g.created_at)).toBeLessThanOrEqual(SKEW_S);
        await updateRoutine(store, {
          userId: A,
          routineId: rA,
          patch: { prompt: 'Something else' },
          promptAuthor: 'user',
        });
        expect((await getRoutineGrantView(store, A, rA))?.state).toBe('spec_changed');
      });
    });

    it('is expired once expires_at has passed, and spec_changed wins over expired', async () => {
      await inTx(async (c) => {
        const store = await seed(c);
        await issueRoutineGrant(store, issue({ ttlS: 60 }));
        // Move the grant two minutes into the past as the table owner (the app role cannot).
        await c.query('RESET ROLE');
        await c.query(
          'UPDATE scheduling.routine_grant SET created_at = created_at - 120, expires_at = expires_at - 120 WHERE routine_id = $1',
          [rA],
        );
        await c.query('SET LOCAL ROLE platform_api_routines');
        expect((await getRoutineGrantView(store, A, rA))?.state).toBe('expired');
        await updateRoutine(store, {
          userId: A,
          routineId: rA,
          patch: { prompt: 'Something else' },
          promptAuthor: 'user',
        });
        expect((await getRoutineGrantView(store, A, rA))?.state).toBe('spec_changed');
      });
    });
  });

  it('revokes the active grant once and says so', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      expect(await revokeRoutineGrant(store, A, rA)).toBe(false);
      await issueRoutineGrant(store, issue());
      expect(await revokeRoutineGrant(store, A, rA)).toBe(true);
      expect(await getActiveRoutineGrant(store, A, rA)).toBeNull();
      expect(await revokeRoutineGrant(store, A, rA)).toBe(false);
    });
  });

  it("treats another user's routine as missing and never shows or revokes its grant", async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      expect(await codeOf(issueRoutineGrant(store, issue({ routineId: rB })))).toBe('not_found');
      await asTenant(c, B);
      await issueRoutineGrant(store, issue({ userId: B, routineId: rB, specHash: specB }));
      await asTenant(c, A);
      expect(await getActiveRoutineGrant(store, A, rB)).toBeNull();
      expect(await revokeRoutineGrant(store, A, rB)).toBe(false);
      await asTenant(c, B);
      expect(await getActiveRoutineGrant(store, B, rB)).not.toBeNull();
    });
  });

  it('removes a routine’s grants with the routine', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      await issueRoutineGrant(store, issue());
      await c.query('DELETE FROM scheduling.routine WHERE id = $1', [rA]);
      const rows = await c.query(ROWS_SQL, [rA]);
      expect(rows.rowCount).toBe(0);
    });
  });

  it('lets platform_api_routines update only revoked_at and never delete a grant', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      await issueRoutineGrant(store, issue());
      await expectDenied(
        c,
        'UPDATE scheduling.routine_grant SET expires_at = expires_at + 1 WHERE routine_id = $1',
        [rA],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        "UPDATE scheduling.routine_grant SET commands = '[]'::jsonb WHERE routine_id = $1",
        [rA],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        'DELETE FROM scheduling.routine_grant WHERE routine_id = $1',
        [rA],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('cannot hold two active grants for one routine, even by a direct insert', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      await issueRoutineGrant(store, issue());
      await expectDenied(
        c,
        `INSERT INTO scheduling.routine_grant
           (id, user_id, routine_id, spec_hash, created_at, expires_at, commands, hosts, limits)
         VALUES ($1, $2, $3, $4, 1, 2, '[{}]', '[]', '{}')`,
        [fixture('G2'), A, rA, 'a'.repeat(64)],
        PG_UNIQUE_VIOLATION,
      );
    });
  });

  it('refuses a stored grant whose expiry is over 30 days after creation', async () => {
    await inTx(async (c) => {
      await seed(c);
      await expectDenied(
        c,
        `INSERT INTO scheduling.routine_grant
           (id, user_id, routine_id, spec_hash, created_at, expires_at, commands, hosts, limits)
         VALUES ($1, $2, $3, $4, 1, 2592002, '[{}]', '[]', '{}')`,
        [fixture('G3'), A, rA, 'a'.repeat(64)],
        '23514',
      );
    });
  });

  it('does not let user A write a grant row for user B’s routine', async () => {
    await inTx(async (c) => {
      await seed(c);
      await expectDenied(
        c,
        `INSERT INTO scheduling.routine_grant
           (id, user_id, routine_id, spec_hash, created_at, expires_at, commands, hosts, limits)
         VALUES ($1, $2, $3, $4, 1, 2, '[{}]', '[]', '{}')`,
        [fixture('G4'), A, rB, 'a'.repeat(64)],
        '42501',
      );
    });
  });

  it('keeps a revoked grant revoked: revoked_at cannot be cleared or moved (infosec L1)', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      await issueRoutineGrant(store, issue());
      await revokeRoutineGrant(store, A, rA);
      const clear = 'UPDATE scheduling.routine_grant SET revoked_at = NULL WHERE routine_id = $1';
      const move =
        'UPDATE scheduling.routine_grant SET revoked_at = revoked_at + 1 WHERE routine_id = $1';
      for (const sql of [clear, move]) {
        await expectDenied(c, sql, [rA], PG_CHECK_VIOLATION);
      }
      expect(await getActiveRoutineGrant(store, A, rA)).toBeNull();
    });
  });

  it('refuses an update that leaves an active grant active', async () => {
    await inTx(async (c) => {
      const store = await seed(c);
      await issueRoutineGrant(store, issue());
      await expectDenied(
        c,
        'UPDATE scheduling.routine_grant SET revoked_at = NULL WHERE routine_id = $1',
        [rA],
        PG_CHECK_VIOLATION,
      );
    });
  });

  describe('a routine change that the spec hash leaves out revokes the grant (infosec L2)', () => {
    const patchAndCheck = async (
      patch: Parameters<typeof updateRoutine>[1]['patch'],
      revoked: boolean,
    ): Promise<void> => {
      await inTx(async (c) => {
        const store = await seed(c);
        await issueRoutineGrant(store, issue());
        await updateRoutine(store, {
          userId: A,
          routineId: rA,
          patch,
          promptAuthor: 'user',
        });
        expect((await getActiveRoutineGrant(store, A, rA)) === null).toBe(revoked);
      });
    };

    it.each([
      ['cron', { cron: '* * * * *' }],
      ['timezone', { timezone: 'Europe/Berlin' }],
      ['delivery', { delivery: 'runs' as const }],
    ])('revokes when the %s changes', async (_name, patch) => {
      await patchAndCheck(patch, true);
    });

    it.each([
      ['name', { name: 'renamed' }],
      ['enabled', { enabled: false }],
      ['the same cron', { cron: '0 9 * * *' }],
    ])('keeps the grant when only %s changes', async (_name, patch) => {
      await patchAndCheck(patch, false);
    });

    it('does not revoke on a prompt edit: the stored hash stops matching instead', async () => {
      await inTx(async (c) => {
        const store = await seed(c);
        const g = await issueRoutineGrant(store, issue());
        await updateRoutine(store, {
          userId: A,
          routineId: rA,
          patch: { prompt: 'Something else' },
          promptAuthor: 'user',
        });
        const now = await getActiveRoutineGrant(store, A, rA);
        expect(now?.spec_hash).toBe(g.spec_hash);
        expect(await specOf(a1, 'Something else')).not.toBe(g.spec_hash);
      });
    });
  });
});
