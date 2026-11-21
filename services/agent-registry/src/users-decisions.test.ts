import { afterEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { UserDirectory } from '@magnet/guard-proto';
import type pg from 'pg';
import { codeOf, startTestClient } from './test-support.js';
import { registerUsers } from './users.js';
import { DELETED_USER, mapDecisionRow, requireLimit } from './users-decisions.js';

const ULID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_B = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const original = process.env.MAGNET_ADMIN_EMAILS;
const admin = { actorUserId: ULID_A, actorEmail: 'a@x.io', actorEmailVerified: true };

afterEach(() => {
  if (original === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
  else process.env.MAGNET_ADMIN_EMAILS = original;
});

const row = (id: string, actor: string | null, target: string | null) => ({
  event_id: id,
  decided_at: new Date('2025-05-14T15:42:00Z'),
  decision: 'approved',
  actor_username: actor,
  target_username: target,
});

/** Starts the service on a pool that records its calls and answers with `rows`. */
async function withPool(rows: unknown[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const fake = {
    query: (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return Promise.resolve({ rows });
    },
  } as unknown as pg.Pool;
  const started = await startTestClient(UserDirectory, (r) => registerUsers(r, fake));
  return { ...started, calls };
}

describe('mapDecisionRow', () => {
  it('shows "Deleted user" for a NULL username and flags it', () => {
    expect(mapDecisionRow(row(ULID_A, null, 'sam'))).toEqual({
      id: ULID_A,
      decidedAt: '2025-05-14T15:42:00.000Z',
      decision: 'approved',
      adminUsername: DELETED_USER,
      adminDeleted: true,
      personUsername: 'sam',
      personDeleted: false,
    });
    expect(mapDecisionRow(row(ULID_A, 'alex', null))).toMatchObject({
      adminUsername: 'alex',
      adminDeleted: false,
      personUsername: DELETED_USER,
      personDeleted: true,
    });
  });
});

describe('requireLimit', () => {
  it('defaults 0 to 50 and accepts 1 to 100', () => {
    expect(requireLimit(0)).toBe(50);
    expect(requireLimit(1)).toBe(1);
    expect(requireLimit(100)).toBe(100);
  });
  it.each([-1, 101, 1.5])('rejects %s', (n) => {
    expect(() => requireLimit(n)).toThrow(/limit must be/);
  });
});

describe('UserDirectory.listAccountDecisions', () => {
  it('refuses a non-admin and does not query', async () => {
    delete process.env.MAGNET_ADMIN_EMAILS;
    const s = await withPool([]);
    try {
      expect(await codeOf(s.client.listAccountDecisions(admin))).toBe(Code.PermissionDenied);
      process.env.MAGNET_ADMIN_EMAILS = 'a@x.io';
      expect(
        await codeOf(s.client.listAccountDecisions({ ...admin, actorEmailVerified: false })),
      ).toBe(Code.PermissionDenied);
      expect(s.calls).toHaveLength(0);
    } finally {
      await s.server.close();
    }
  });

  it('validates ids, cursor and limit before the DB', async () => {
    process.env.MAGNET_ADMIN_EMAILS = 'a@x.io';
    const s = await withPool([]);
    try {
      const bad = [
        { actorUserId: 'nope' },
        { cursor: 'not-a-ulid' },
        { limit: 101 },
        { limit: -5 },
      ];
      for (const b of bad) {
        expect(await codeOf(s.client.listAccountDecisions({ ...admin, ...b }))).toBe(
          Code.InvalidArgument,
        );
      }
      expect(s.calls).toHaveLength(0);
    } finally {
      await s.server.close();
    }
  });

  it('calls registry.list_account_decisions with limit+1 and the cursor, and maps the page', async () => {
    process.env.MAGNET_ADMIN_EMAILS = 'a@x.io';
    const s = await withPool([row(ULID_B, 'alex', null), row(ULID_A, 'alex', 'sam')]);
    try {
      const res = await s.client.listAccountDecisions({ ...admin, limit: 1, cursor: ULID_B });
      expect(s.calls[0]?.sql).toContain('registry.list_account_decisions');
      expect(s.calls[0]?.params).toEqual([2, ULID_B]);
      expect(res.decisions).toHaveLength(1);
      expect(res.decisions[0]).toMatchObject({ id: ULID_B, personUsername: DELETED_USER });
      expect(res.nextCursor).toBe(ULID_B);
      const last = await s.client.listAccountDecisions({ ...admin, limit: 5 });
      expect(s.calls[1]?.params).toEqual([6, null]);
      expect(last.decisions).toHaveLength(2);
      expect(last.nextCursor).toBe('');
    } finally {
      await s.server.close();
    }
  });

  it('never returns email, display name or payload fields', async () => {
    process.env.MAGNET_ADMIN_EMAILS = 'a@x.io';
    const s = await withPool([{ ...row(ULID_A, 'a', 'b'), email: 'x@y.z', payload: {} }]);
    try {
      const res = await s.client.listAccountDecisions(admin);
      expect(Object.keys(res.decisions[0] ?? {}).sort()).toEqual(
        [
          '$typeName',
          'adminDeleted',
          'adminUsername',
          'decidedAt',
          'decision',
          'id',
          'personDeleted',
          'personUsername',
        ].sort(),
      );
    } finally {
      await s.server.close();
    }
  });
});
