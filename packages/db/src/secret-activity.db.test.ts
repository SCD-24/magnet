import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';
import { routineNamesOf, secretUnattendedActivity } from './secret-activity.js';

const AGENT = fixture('SA');
const SID = '4f0c3f0e-8b1a-4a52-9a53-0d1f6c1a0001';
const OLD_SID = '4f0c3f0e-8b1a-4a52-9a53-0d1f6c1a0002';
const ROUTINE = fixture('SR');
const WINDOW = 'policy.secret_unattended_window';
const SWITCH = 'policy.secret_allow_unattended_changed';
const SINCE = new Date('2026-01-01T00:00:00Z');
const LIMIT = 51;
const HASH = '3fa9c1d2' + 'a'.repeat(56);
const ACTIVITY = 'SELECT * FROM event_log.secret_unattended_activity($1, $2, $3, $4, $5, $6)';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const NAMES = 'SELECT * FROM scheduling.routine_names($1::text[])';
const ROUTINE_SQL = `INSERT INTO scheduling.routine (id, user_id, agent_id, name, kind, cron, prompt)
  VALUES ($1, $2, $3, 'Nightly push', 'schedule', '0 9 * * *', 'p')`;

async function event(
  c: pg.Client,
  id: string,
  user: string,
  type: string,
  payload: object,
  at = '2026-06-01T10:00:00Z',
  origin: { source: string; trust: string } = { source: 'policy-guard', trust: 'system' },
): Promise<void> {
  await asTenant(c, user);
  await c.query(
    `INSERT INTO event_log.event (id, user_id, type, payload, occurred_at, source, trust)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`,
    [id, user, type, JSON.stringify(payload), at, origin.source, origin.trust],
  );
}

const used = (c: pg.Client, id: string, user: string, over: object = {}, at?: string) =>
  event(
    c,
    id,
    user,
    WINDOW,
    { secret: 'gh', host: 'api.github.com', routine_id: ROUTINE, action_hash: HASH, ...over },
    at,
  );

async function read(
  c: pg.Client,
  user: string,
  args: unknown[],
): Promise<Record<string, unknown>[]> {
  await asTenant(c, user);
  await c.query('SET LOCAL ROLE platform_api_secrets');
  try {
    return (await c.query(ACTIVITY, args)).rows;
  } finally {
    await c.query('RESET ROLE');
  }
}

describe.skipIf(!dbUrl)('secret unattended activity, migration 0351 (integration)', () => {
  it('returns the caller own events of one secret, newest first, with a short hash', async () => {
    await inTx(async (c) => {
      await used(c, fixture('S1'), A, {}, '2026-06-01T10:00:00Z');
      await event(c, fixture('S2'), A, SWITCH, {
        name: 'gh',
        host: 'api.github.com',
        to: 'true',
        changed_by: A,
      });
      await used(c, fixture('S3'), A, { routine_id: undefined, action_hash: 'zz' });
      const rows = await read(c, A, [SID, 'gh', 'api.github.com', SINCE, null, LIMIT]);
      expect(rows.map((r) => r['id'])).toEqual([fixture('S3'), fixture('S2'), fixture('S1')]);
      expect(rows[2]).toMatchObject({
        kind: 'used',
        routine_id: ROUTINE,
        command_hash: '3fa9c1d2',
      });
      expect(rows[1]).toMatchObject({ kind: 'changed', turned_on: true, changed_by: A });
      expect(rows[0]).toMatchObject({ routine_id: null, command_hash: null });
    });
  });

  it('never shows another user, another secret, another host or events before since', async () => {
    await inTx(async (c) => {
      await used(c, fixture('S4'), B);
      await used(c, fixture('S5'), A, { secret: 'other' });
      await used(c, fixture('S6'), A, { host: 'api.other.com' });
      await used(c, fixture('S7'), A, {}, '2025-01-01T00:00:00Z');
      expect(await read(c, A, [SID, 'gh', 'api.github.com', SINCE, null, LIMIT])).toEqual([]);
      expect(await read(c, '', [SID, 'gh', 'api.github.com', SINCE, null, LIMIT])).toEqual([]);
    });
  });

  it('hides events that do not come from the guard or the store as system', async () => {
    await inTx(async (c) => {
      const payload = { secret: 'gh', host: 'api.github.com', routine_id: ROUTINE };
      const forged = [
        { source: 'policy-guard', trust: 'untrusted' },
        { source: 'agent', trust: 'system' },
      ];
      for (const [i, origin] of forged.entries())
        await event(c, fixture(`F${i}`), A, WINDOW, payload, undefined, origin);
      await event(c, fixture('F9'), A, WINDOW, payload, undefined, {
        source: 'operational-store',
        trust: 'system',
      });
      const rows = await read(c, A, [SID, 'gh', 'api.github.com', SINCE, null, LIMIT]);
      expect(rows.map((r) => r['id'])).toEqual([fixture('F9')]);
    });
  });

  it('pages by the last id and caps the page', async () => {
    await inTx(async (c) => {
      for (const x of ['1', '2', '3']) await used(c, fixture(`P${x}`), A);
      const first = await read(c, A, [SID, 'gh', 'api.github.com', SINCE, null, 2]);
      expect(first).toHaveLength(2);
      const rest = await read(c, A, [SID, 'gh', 'api.github.com', SINCE, first[1]?.['id'], LIMIT]);
      expect(rest.map((r) => r['id'])).toEqual([fixture('P1')]);
      expect(await read(c, A, [SID, 'gh', 'api.github.com', SINCE, null, 0])).toEqual([]);
    });
  });

  it('is callable by platform_api_secrets only, which cannot read the table', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_reader');
      await expectDenied(c, ACTIVITY, [SID, 'gh', 'h', SINCE, null, 1], PG_INSUFFICIENT_PRIVILEGE);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE platform_api_secrets');
      await expectDenied(c, 'SELECT 1 FROM event_log.event', [], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, 'SELECT 1 FROM scheduling.routine', [], PG_INSUFFICIENT_PRIVILEGE);
      await c.query('RESET ROLE');
    });
  });

  it('hides what happened to a deleted secret from one made again with the same name and host', async () => {
    await inTx(async (c) => {
      const add = `INSERT INTO runtime.user_secret (user_id, name, host, scheme, status, created_at)
        VALUES ($1, 'gh', 'api.github.com', 'bearer', $2, $3) RETURNING created_at`;
      await asTenant(c, A);
      await c.query(add, [A, 'revoked', '2026-03-01T00:00:00Z']);
      await used(c, fixture('R1'), A, {}, '2026-04-01T10:00:00Z');
      await c.query('DELETE FROM runtime.user_secret WHERE user_id = $1', [A]);
      const again = await c.query<{ created_at: Date }>(add, [A, 'set', '2026-05-01T00:00:00Z']);
      const since = again.rows[0]?.created_at ?? SINCE;
      await used(c, fixture('R2'), A, {}, '2026-06-01T10:00:00Z');
      const rows = await read(c, A, [SID, 'gh', 'api.github.com', since, null, LIMIT]);
      expect(rows.map((r) => r['id'])).toEqual([fixture('R2')]);
    });
  });

  it('matches events that carry a secret id by that id, not by name, host or time', async () => {
    await inTx(async (c) => {
      await used(c, fixture('N1'), A, { secret_id: SID }, '2020-01-01T00:00:00Z');
      await used(c, fixture('N2'), A, { secret_id: OLD_SID });
      await used(c, fixture('N3'), A, {
        secret_id: SID,
        secret: 'renamed',
        host: 'moved.example.com',
      });
      await event(c, fixture('N4'), A, SWITCH, {
        secret_id: SID,
        name: 'gh',
        host: 'api.github.com',
        to: 'false',
        changed_by: A,
      });
      await event(c, fixture('N5'), A, SWITCH, {
        secret_id: OLD_SID,
        name: 'gh',
        host: 'api.github.com',
        to: 'true',
        changed_by: A,
      });
      const rows = await read(c, A, [SID, 'gh', 'api.github.com', SINCE, null, LIMIT]);
      expect(rows.map((r) => r['id'])).toEqual([fixture('N4'), fixture('N3'), fixture('N1')]);
      const old = await read(c, A, [OLD_SID, 'gh', 'api.github.com', SINCE, null, LIMIT]);
      expect(old.map((r) => r['id'])).toEqual([fixture('N5'), fixture('N2')]);
    });
  });

  it('keeps an old event without a secret id to the name, host and creation time of its secret', async () => {
    await inTx(async (c) => {
      await used(c, fixture('M1'), A, {}, '2025-01-01T00:00:00Z');
      await used(c, fixture('M2'), A, {});
      await used(c, fixture('M3'), A, { secret_id: OLD_SID });
      const rows = await read(c, A, [SID, 'gh', 'api.github.com', SINCE, null, LIMIT]);
      expect(rows.map((r) => r['id'])).toEqual([fixture('M2')]);
    });
  });

  it('shows a recreated secret only what happened to it, by the ids the events carry', async () => {
    await inTx(async (c) => {
      const add = `INSERT INTO runtime.user_secret (user_id, name, host, scheme, status, created_at)
        VALUES ($1, 'gh', 'api.github.com', 'bearer', 'set', $2) RETURNING id, created_at`;
      await asTenant(c, A);
      const first = await c.query<{ id: string }>(add, [A, '2026-03-01T00:00:00Z']);
      await c.query('DELETE FROM runtime.user_secret WHERE user_id = $1', [A]);
      const again = await c.query<{ id: string; created_at: Date }>(add, [
        A,
        '2026-05-01T00:00:00Z',
      ]);
      const [was, now] = [first.rows[0]?.id ?? '', again.rows[0]?.id ?? ''];
      expect(was).not.toBe(now);
      await used(c, fixture('X1'), A, { secret_id: was }, '2026-06-01T10:00:00Z');
      await used(c, fixture('X2'), A, { secret_id: now }, '2026-06-01T11:00:00Z');
      const since = again.rows[0]?.created_at ?? SINCE;
      const rows = await read(c, A, [now, 'gh', 'api.github.com', since, null, LIMIT]);
      expect(rows.map((r) => r['id'])).toEqual([fixture('X2')]);
    });
  });

  it('names only the caller own routines', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(USER_SQL, [A, `sa-${A}`]);
      await asTenant(c, B);
      await c.query(USER_SQL, [B, `sb-${B}`]);
      await asTenant(c, A);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        AGENT,
        A,
      ]);
      await c.query(ROUTINE_SQL, [ROUTINE, A, AGENT]);
      await c.query('SET LOCAL ROLE platform_api_secrets');
      const mine = await c.query(NAMES, [[ROUTINE, fixture('SZ')]]);
      expect(mine.rows).toEqual([{ id: ROUTINE, name: 'Nightly push' }]);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE platform_api_secrets');
      expect((await c.query(NAMES, [[ROUTINE]])).rows).toEqual([]);
      expect(await routineNamesOf(c, [])).toEqual(new Map());
      expect(await routineNamesOf(c, [ROUTINE])).toEqual(new Map());
      await asTenant(c, A);
      expect(await routineNamesOf(c, [ROUTINE])).toEqual(new Map([[ROUTINE, 'Nightly push']]));
      const wire = await secretUnattendedActivity(c, {
        secretId: SID,
        name: 'gh',
        host: 'api.github.com',
        since: SINCE,
        before: null,
        limit: LIMIT,
      });
      expect(wire).toEqual([]);
      await c.query('RESET ROLE');
    });
  });
});
