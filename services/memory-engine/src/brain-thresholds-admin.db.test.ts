/**
 * BrainAdmin threshold RPCs over real Postgres RLS (needs a migrated `DATABASE_URL`, a
 * non-superuser login so RLS applies; the DB suite is skipped without it). The caller check
 * needs no database.
 */
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import { createLogger, peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { createBrainAdminHandlers } from './brain-admin.js';
import { DEFAULT_THRESHOLDS, TUNABLE } from './brain/thresholds.js';

const databaseUrl = process.env.DATABASE_URL;
const logger = createLogger('memory-engine-brain-thresholds-test', 'silent');
const ctxOf = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as HandlerContext;
const platform = ctxOf(spiffeId('platform-api'));
const RETEST = 'retestOneIn';
const ACTIVATION = 'activationTasks';

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => ConnectError.from(e).code,
  );
}

describe('BrainAdmin threshold caller check', () => {
  const pool = {
    connect: () => {
      throw new Error('database must not be reached');
    },
  } as unknown as pg.Pool;
  const h = createBrainAdminHandlers(pool, logger);
  const worker = ctxOf(spiffeId('agent-worker'));
  const user = { userId: ulid() };
  const calls = {
    listThresholds: () => h.listThresholds(user, worker),
    lockThreshold: () => h.lockThreshold({ ...user, name: ACTIVATION }, worker),
    unlockThreshold: () => h.unlockThreshold({ ...user, name: ACTIVATION }, worker),
    listThresholdChanges: () => h.listThresholdChanges({ ...user, limit: 5 }, worker),
  };

  it.each(Object.entries(calls))('%s refuses a non-platform-api peer', async (_name, call) => {
    expect(await codeOf(call())).toBe(Code.PermissionDenied);
  });

  it('lets platform-api through to validation', async () => {
    const bad = { userId: 'nope' };
    expect(await codeOf(h.listThresholds(bad, platform))).toBe(Code.InvalidArgument);
    expect(await codeOf(h.lockThreshold({ ...bad, name: ACTIVATION }, platform))).toBe(
      Code.InvalidArgument,
    );
    expect(await codeOf(h.unlockThreshold({ ...bad, name: ACTIVATION }, platform))).toBe(
      Code.InvalidArgument,
    );
    expect(await codeOf(h.listThresholdChanges({ ...bad, limit: 0 }, platform))).toBe(
      Code.InvalidArgument,
    );
  });
});

describe.skipIf(databaseUrl === undefined)('BrainAdmin thresholds (requires DATABASE_URL)', () => {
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
  const list = async (userId: string) => (await h.listThresholds({ userId }, platform)).thresholds;
  const one = async (userId: string, name: string) =>
    (await list(userId)).find((t) => t.name === name)!;
  const changes = async (userId: string, limit = 0) =>
    (await h.listThresholdChanges({ userId, limit }, platform)).changes;

  afterAll(async () => {
    for (const u of users) {
      await asWriter(u, async (c) => {
        await c.query('DELETE FROM brain.threshold_change');
        await c.query('DELETE FROM brain.threshold');
      });
    }
    await pool.end();
  });

  it('lists every tunable with its default, band and unlocked state', async () => {
    const rows = await list(newUser());
    expect(rows.map((r) => r.name)).toEqual(TUNABLE.map((t) => t.name));
    for (const t of TUNABLE) {
      const r = rows.find((x) => x.name === t.name)!;
      expect([r.value, r.floor, r.ceiling, r.defaultValue]).toEqual([
        t.defaultValue,
        t.floor,
        t.ceiling,
        t.defaultValue,
      ]);
      expect([r.locked, r.reason]).toEqual([false, 'default']);
    }
  });

  it('locks at a value inside the band and logs a locked change', async () => {
    const u = newUser();
    const t = TUNABLE.find((x) => x.name === ACTIVATION)!;
    await h.lockThreshold({ userId: u, name: ACTIVATION, value: t.ceiling }, platform);
    const row = await one(u, ACTIVATION);
    expect([row.value, row.locked]).toEqual([t.ceiling, true]);
    expect(row.updatedAt).not.toBe('');
    const [change] = await changes(u);
    expect(change).toMatchObject({
      name: ACTIVATION,
      oldValue: DEFAULT_THRESHOLDS.activationTasks,
      newValue: t.ceiling,
      kind: 'locked',
    });
  });

  it('accepts the retest value below its default (band floor 5)', async () => {
    const u = newUser();
    await h.lockThreshold({ userId: u, name: RETEST, value: 5 }, platform);
    expect((await one(u, RETEST)).value).toBe(5);
  });

  it('refuses a value outside the band and changes nothing', async () => {
    const u = newUser();
    const t = TUNABLE.find((x) => x.name === ACTIVATION)!;
    for (const value of [t.floor - 1, t.ceiling + 1, Number.NaN]) {
      const call = h.lockThreshold({ userId: u, name: ACTIVATION, value }, platform);
      expect(await codeOf(call)).toBe(Code.InvalidArgument);
    }
    expect((await one(u, ACTIVATION)).locked).toBe(false);
    expect(await changes(u)).toEqual([]);
  });

  it('locks at the current value when no value is given', async () => {
    const u = newUser();
    await h.lockThreshold({ userId: u, name: RETEST }, platform);
    const row = await one(u, RETEST);
    expect([row.value, row.locked]).toEqual([DEFAULT_THRESHOLDS.retestOneIn, true]);
    const [change] = await changes(u);
    expect([change?.oldValue, change?.newValue]).toEqual([10, 10]);
  });

  it('unlocks, keeps the value and logs an unlocked change', async () => {
    const u = newUser();
    await h.lockThreshold({ userId: u, name: ACTIVATION, value: 3 }, platform);
    await h.unlockThreshold({ userId: u, name: ACTIVATION }, platform);
    const row = await one(u, ACTIVATION);
    expect([row.value, row.locked]).toEqual([3, false]);
    const [change] = await changes(u);
    expect(change).toMatchObject({ kind: 'unlocked', oldValue: 3, newValue: 3 });
  });

  it('answers NotFound for an unknown name', async () => {
    const u = newUser();
    expect(await codeOf(h.lockThreshold({ userId: u, name: 'nope' }, platform))).toBe(
      Code.NotFound,
    );
    expect(await codeOf(h.unlockThreshold({ userId: u, name: 'nope' }, platform))).toBe(
      Code.NotFound,
    );
  });

  it('lists changes newest first with a stable tie order, default 50, max 200', async () => {
    const u = newUser();
    const ids = Array.from({ length: 250 }, () => ulid());
    await asWriter(u, (c) =>
      c.query(
        `INSERT INTO brain.threshold_change (id, user_id, name, old_value, new_value, reason, kind, at)
         SELECT i, $2, 'activationTasks', 2, 2, 'seed', 'tuned', '2026-01-01T00:00:00Z'
         FROM unnest($1::text[]) AS i`,
        [ids, u],
      ),
    );
    await asWriter(u, (c) =>
      c.query(`UPDATE brain.threshold_change SET at = '2026-02-01T00:00:00Z' WHERE id = $1`, [
        ids[0],
      ]),
    );
    const sortedDesc = [...ids.slice(1)].sort().reverse();
    const top = await changes(u, 0);
    expect(top).toHaveLength(50);
    expect(top.map((c) => c.id)).toEqual([ids[0], ...sortedDesc.slice(0, 49)]);
    expect(await changes(u, 3)).toHaveLength(3);
    expect(await changes(u, 10_000)).toHaveLength(200);
  });

  it('isolates tenants', async () => {
    const a = newUser();
    const b = newUser();
    await h.lockThreshold({ userId: a, name: ACTIVATION, value: 4 }, platform);
    const other = await one(b, ACTIVATION);
    expect([other.value, other.locked]).toEqual([DEFAULT_THRESHOLDS.activationTasks, false]);
    expect(await changes(b)).toEqual([]);
    await h.unlockThreshold({ userId: b, name: ACTIVATION }, platform);
    expect((await one(a, ACTIVATION)).locked).toBe(true);
  });

  // The job's lock key is `brain.job:<user>`; holding it elsewhere must stall lock and unlock,
  // so a drifted key here would let the call finish while the lock is still held.
  it.each(['lock', 'unlock'] as const)('%s waits for the per-user job lock', async (which) => {
    const u = newUser();
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `brain.job:${u}`,
      ]);
      let settled = false;
      const call = (
        which === 'lock'
          ? h.lockThreshold({ userId: u, name: ACTIVATION, value: 3 }, platform)
          : h.unlockThreshold({ userId: u, name: ACTIVATION }, platform)
      ).finally(() => {
        settled = true;
      });
      // The call is parked on the lock once another backend waits on an advisory lock.
      let waiting = false;
      for (let i = 0; i < 5000 && !waiting && !settled; i += 1) {
        const r = await holder.query(
          "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
        );
        waiting = (r.rowCount ?? 0) > 0;
      }
      expect({ waiting, settled }).toEqual({ waiting: true, settled: false });
      await holder.query('COMMIT');
      await call;
    } finally {
      holder.release();
    }
    expect((await changes(u)).length).toBe(1);
  });
});
