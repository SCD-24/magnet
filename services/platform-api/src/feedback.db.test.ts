/**
 * Feedback reports over real Postgres: row-level security per user, the hourly limit under
 * concurrent submissions, and the administrator list, with the pool as a role that holds
 * `platform_api_feedback` the way the deployed platform-api role does.
 *
 * Needs a Postgres (`DATABASE_URL`, migrated on start); skipped cleanly without it.
 */
import { withUserContext } from '@magnet/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startRoomsHarness } from './rooms-harness.js';
import type { Caller, RoomsHarness } from './rooms-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const LIMIT = 10;
const originalAdmins = process.env.MAGNET_ADMIN_EMAILS;

interface Report {
  id: string;
  user_id: string;
  text: string;
  client: unknown;
}
interface Page {
  reports: Report[];
  nextBefore: string | null;
}

describe.skipIf(databaseUrl === undefined)('feedback (requires DATABASE_URL)', () => {
  let h: RoomsHarness;

  beforeAll(async () => {
    h = await startRoomsHarness(databaseUrl ?? '');
    await h.admin.query('GRANT platform_api_feedback TO platform_api_rooms_test');
    // The stub verifier's verified email for token good-a.
    process.env.MAGNET_ADMIN_EMAILS = 'a@example.com';
  });
  afterAll(async () => {
    if (originalAdmins === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
    else process.env.MAGNET_ADMIN_EMAILS = originalAdmins;
    await h.close();
  });

  const file = (user: Caller, text: string) =>
    h.call('POST', '/v1/feedback', user, {
      kind: 'bug',
      text,
      client: { path: '/p?secret=1' },
    });
  const list = async (query: string): Promise<Page> => {
    const res = await h.call('GET', `/v1/admin/feedback${query}`, 'a');
    expect(res.status).toBe(200);
    return (await res.json()) as Page;
  };

  it('allows one user ten reports an hour, even sent at once, and others their own', async () => {
    const sent = await Promise.all(Array.from({ length: LIMIT + 3 }, () => file('b', 'from b')));
    const statuses = sent.map((r) => r.status).sort();
    expect(statuses).toEqual([...Array<number>(LIMIT).fill(201), 429, 429, 429]);
    expect((await file('a', 'from a')).status).toBe(201);
  });

  it('shows a user only their own rows under row-level security', async () => {
    const sql = `SELECT DISTINCT user_id FROM runtime.feedback_report`;
    const client = await h.admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE platform_api_feedback');
      await client.query("SELECT set_config('app.user_id', $1, true)", [h.userA]);
      expect((await client.query(sql)).rows).toEqual([{ user_id: h.userA }]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('lists every user’s reports to an administrator, newest first, in pages', async () => {
    const newest = (await (await file('a', 'newest')).json()) as { id: string };
    const first = await list('?limit=1');
    expect(first.reports).toMatchObject([
      { id: newest.id, user_id: h.userA, text: 'newest', client: { path: '/p' } },
    ]);
    expect(first.nextBefore).toBe(newest.id);
    const next = await list(`?limit=200&before=${newest.id}`);
    const ids = next.reports.map((r) => r.id);
    expect(ids).toEqual([...ids].sort().reverse());
    expect(ids).not.toContain(newest.id);
    expect(next.reports.some((r) => r.user_id === h.userB)).toBe(true);
  });

  it('refuses a non-administrator and malformed paging', async () => {
    expect((await h.call('GET', '/v1/admin/feedback', 'b')).status).toBe(403);
    for (const q of ['?limit=0', '?limit=x', '?before=abc']) {
      expect((await h.call('GET', `/v1/admin/feedback${q}`, 'a')).status).toBe(400);
    }
  });

  it('accepts a report again once the counted ones are over an hour old', async () => {
    await withUserContext(h.admin, h.userB, (c) =>
      c.query(
        `UPDATE runtime.feedback_report SET created_at = now() - interval '61 minutes'
          WHERE user_id = $1`,
        [h.userB],
      ),
    );
    expect((await file('b', 'later')).status).toBe(201);
  });
});
