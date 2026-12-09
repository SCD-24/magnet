import { afterEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { UserDirectory } from '@magnet/guard-proto';
import type pg from 'pg';
import { startTestClient } from './test-support.js';
import {
  claimFirstAdmin,
  firstUserAdminEnabled,
  isFirstAdmin,
  isLoopbackHttpIssuer,
} from './first-admin.js';
import { registerUsers } from './users.js';
import { requireAdmin } from './users-accounts.js';

const ULID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_B = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const LOCAL = 'http://localhost:8080/realms/magnet';
const DOMAIN = 'https://auth.magnet.example.com/realms/magnet';

afterEach(() => {
  vi.unstubAllEnvs();
});

/** In-memory stand-in for the registry functions: the first user to ask holds the claim. */
function fakePool() {
  const calls: string[] = [];
  const status = new Map<string, string>();
  let holder: string | null = null;
  const pool = {
    query: (sql: string, params: unknown[]) => {
      calls.push(sql);
      const id = String(params[0]);
      if (sql.includes('claim_first_admin')) {
        if (holder === null && status.has(id)) holder = id;
        if (holder === id) status.set(id, 'approved');
        return Promise.resolve({ rows: [{ held: holder === id }] });
      }
      if (sql.includes('is_first_admin'))
        return Promise.resolve({ rows: [{ held: holder === id }] });
      if (sql.includes('get_account_status')) {
        return Promise.resolve({ rows: [{ status: status.get(id) ?? 'pending' }] });
      }
      if (!status.has(id)) status.set(id, 'pending');
      return Promise.resolve({
        rows: [
          { id, username: 'u', default_agent_id: null, created: true, status: status.get(id) },
        ],
      });
    },
  } as unknown as pg.Pool;
  return { pool, calls, status, holder: () => holder };
}

describe('first-user-admin switches', () => {
  it('is on only for exactly 1', () => {
    for (const v of [undefined, '', '0', 'true', ' 1', '1 ', 'yes']) {
      expect(firstUserAdminEnabled(v), String(v)).toBe(false);
    }
    expect(firstUserAdminEnabled('1')).toBe(true);
  });

  it('accepts only an http loopback issuer', () => {
    for (const ok of [LOCAL, 'http://127.0.0.1:8080/realms/magnet', 'http://[::1]:8080/r']) {
      expect(isLoopbackHttpIssuer(ok), ok).toBe(true);
    }
    for (const bad of [
      DOMAIN,
      'https://localhost:8080/realms/magnet',
      'http://localhost.evil.example/realms/magnet',
      'http://evil.example/localhost',
      'http://localhost@evil.example/',
      'http://10.0.0.5:8080/realms/magnet',
      'localhost',
      '',
    ]) {
      expect(isLoopbackHttpIssuer(bad), bad).toBe(false);
    }
  });
});

describe('claimFirstAdmin and isFirstAdmin', () => {
  it('do not touch the database while the rule is off', async () => {
    vi.stubEnv('MAGNET_FIRST_USER_ADMIN', '');
    const { pool, calls } = fakePool();
    expect(await claimFirstAdmin(pool, ULID_A, LOCAL)).toBe(false);
    expect(await isFirstAdmin(pool, ULID_A)).toBe(false);
    expect(calls).toEqual([]);
  });

  it('do not touch the database for a non-loopback issuer even with the flag on (domain mode)', async () => {
    vi.stubEnv('MAGNET_FIRST_USER_ADMIN', '1');
    const { pool, calls } = fakePool();
    expect(await claimFirstAdmin(pool, ULID_A, DOMAIN)).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('EnsureUser with the first-admin rule', () => {
  async function ensureTwice(issuer: string) {
    const f = fakePool();
    const started = await startTestClient(UserDirectory, (r) => registerUsers(r, f.pool));
    try {
      const first = await started.client.ensureUser({
        issuer,
        subject: 's1',
        preferredUsername: 'a',
      });
      const second = await started.client.ensureUser({
        issuer,
        subject: 's2',
        preferredUsername: 'b',
      });
      return { first, second, f };
    } finally {
      await started.server.close();
    }
  }

  it('local mode: the first user is the admin and approved; the second is neither', async () => {
    vi.stubEnv('MAGNET_FIRST_USER_ADMIN', '1');
    const { first, second, f } = await ensureTwice(LOCAL);
    expect(first).toMatchObject({ firstAdmin: true, status: 'approved' });
    expect(second).toMatchObject({ firstAdmin: false, status: 'pending' });
    expect(f.holder()).toBe(first.userId);
  });

  it('domain mode: both users unchanged (pending, not admin) and no claim call', async () => {
    vi.stubEnv('MAGNET_FIRST_USER_ADMIN', '1');
    const { first, second, f } = await ensureTwice(DOMAIN);
    for (const u of [first, second])
      expect(u).toMatchObject({ firstAdmin: false, status: 'pending' });
    expect(f.calls.join('\n')).not.toContain('claim_first_admin');
  });

  it('flag off with a local issuer: unchanged, no claim call', async () => {
    vi.stubEnv('MAGNET_FIRST_USER_ADMIN', '');
    const { first, second, f } = await ensureTwice(LOCAL);
    for (const u of [first, second])
      expect(u).toMatchObject({ firstAdmin: false, status: 'pending' });
    expect(f.calls.join('\n')).not.toContain('claim_first_admin');
  });
});

describe('requireAdmin and the claim holder', () => {
  const actor = (id: string) => ({ actorUserId: id, actorEmail: '', actorEmailVerified: false });

  it('lets the holder through only while the flag is on, and never another user', async () => {
    vi.stubEnv('MAGNET_ADMIN_EMAILS', '');
    const f = fakePool();
    f.status.set(ULID_A, 'pending');
    f.status.set(ULID_B, 'pending');
    vi.stubEnv('MAGNET_FIRST_USER_ADMIN', '1');
    expect(await claimFirstAdmin(f.pool, ULID_A, LOCAL)).toBe(true);
    await expect(requireAdmin(f.pool, actor(ULID_A))).resolves.toBeUndefined();
    await expect(requireAdmin(f.pool, actor(ULID_B))).rejects.toMatchObject({
      code: Code.PermissionDenied,
    });
    vi.stubEnv('MAGNET_FIRST_USER_ADMIN', '');
    await expect(requireAdmin(f.pool, actor(ULID_A))).rejects.toMatchObject({
      code: Code.PermissionDenied,
    });
  });

  it('still honours a verified MAGNET_ADMIN_EMAILS address with the flag off', async () => {
    vi.stubEnv('MAGNET_FIRST_USER_ADMIN', '');
    vi.stubEnv('MAGNET_ADMIN_EMAILS', 'boss@x.io');
    const { pool } = fakePool();
    await expect(
      requireAdmin(pool, {
        actorUserId: ULID_B,
        actorEmail: 'Boss@x.io',
        actorEmailVerified: true,
      }),
    ).resolves.toBeUndefined();
  });
});
