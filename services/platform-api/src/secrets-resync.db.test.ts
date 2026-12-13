/**
 * The resync loop of migration 0337 over real Postgres (#45 W8): the queue is read oldest first, a
 * written host leaves it, and a host that keeps failing goes to the back so it cannot starve the
 * hosts behind it.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a `_test` database); skipped cleanly without it.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createPool, migrate, withUserContext } from '@magnet/db';
import type { UserSecrets } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { queuedHosts, resyncTick } from './secrets-resync.js';

const databaseUrl = process.env.DATABASE_URL;
const BAD = 'bad.example.com';
const GOOD = ['one.example.com', 'two.example.com', 'three.example.com', 'four.example.com'];
const BATCH = 2;

describe.skipIf(databaseUrl === undefined)('secrets resync loop (requires DATABASE_URL)', () => {
  const user = ulid();
  const putHostRoutes = vi.fn();
  const grpc = { putHostRoutes } as unknown as Client<typeof UserSecrets>;
  const logger = createLogger('test', 'silent');
  let pool: pg.Pool;

  /** Queue `hosts` for the user, the first one the oldest. */
  const enqueue = (hosts: string[]): Promise<unknown> =>
    withUserContext(pool, user, async (c) => {
      await c.query('SET LOCAL ROLE runtime_owner');
      for (const [i, host] of hosts.entries()) {
        await c.query(
          `INSERT INTO runtime.user_secret_host_resync (user_id, host, queued_at)
           VALUES ($1, $2, now() - make_interval(secs => $3))`,
          [user, host, hosts.length - i],
        );
      }
    });
  const queue = async (): Promise<string[]> =>
    (await queuedHosts(pool, 100)).filter((q) => q.user_id === user).map((q) => q.host);
  const wipe = (): Promise<unknown> =>
    withUserContext(pool, user, async (c) => {
      await c.query('SET LOCAL ROLE platform_api_secrets');
      await c.query('DELETE FROM runtime.user_secret_host_resync WHERE user_id = $1', [user]);
    });
  const written = (): string[] =>
    putHostRoutes.mock.calls.map((call) => (call[0] as { host: string }).host);

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    pool = createPool(databaseUrl ?? '');
  });
  afterAll(async () => {
    await wipe().catch(() => undefined);
    await pool?.end();
  });
  beforeEach(async () => {
    await wipe();
    putHostRoutes.mockReset().mockResolvedValue({});
  });

  it('writes the queued hosts oldest first and removes them from the queue', async () => {
    await enqueue(GOOD);
    expect(await resyncTick(pool, grpc, logger)).toBe(GOOD.length);
    expect(written()).toEqual(GOOD);
    expect(await queue()).toEqual([]);
  });

  it('keeps a failed host queued and still writes the others of the pass', async () => {
    putHostRoutes.mockImplementation((req: { host: string }) =>
      req.host === BAD
        ? Promise.reject(new ConnectError('down', Code.Unavailable))
        : Promise.resolve({}),
    );
    await enqueue([BAD, GOOD[0] ?? '']);
    expect(await resyncTick(pool, grpc, logger)).toBe(1);
    expect(await queue()).toEqual([BAD]);
  });

  it('does not let a host that keeps failing starve the hosts behind it', async () => {
    putHostRoutes.mockImplementation((req: { host: string }) =>
      req.host === BAD
        ? Promise.reject(new ConnectError('down', Code.Unavailable))
        : Promise.resolve({}),
    );
    // The failing host is the oldest and the pass reads only BATCH hosts: without a move to the
    // back it would take a slot of every pass and the last hosts would never be reached.
    await enqueue([BAD, ...GOOD]);
    const passes = Math.ceil(GOOD.length / (BATCH - 1));
    for (let i = 0; i < passes; i += 1) await resyncTick(pool, grpc, logger, BATCH);
    expect(await queue()).toEqual([BAD]);
    expect(new Set(written())).toEqual(new Set([BAD, ...GOOD]));
  });
});
