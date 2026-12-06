import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  SharedFileConflictError,
  deleteSharedFile,
  putSharedFile,
  type SharedObjectStore,
} from './shared-files.js';
import { A, fixture } from './__fixtures__/db.js';
import { fakePool } from './testing/index.js';

// #1430 step 2: a path that drops a reference writes a computer.shared_object_release row in its
// own transaction, under the tenant lock. Unit level: a scripted pool, no live store.
const agent = fixture('A1');
const body = new Uint8Array(3);
const user = { kind: 'user' } as const;
type Call = { sql: string; params: unknown[] };

const existing = (key: string): Record<string, unknown> => ({
  id: fixture('F1'),
  user_id: A,
  path: 'docs/a.txt',
  object_key: key,
  size_bytes: 3,
  content_type: 'text/plain',
  sha256: 'a'.repeat(64),
  version: 1,
  updated_by: 'platform-api',
  created_at: new Date(0),
  updated_at: new Date(0),
});

function scripted(handler: (sql: string) => unknown[] | Error | undefined): {
  pool: pg.Pool;
  log: Call[];
} {
  const { pool, calls } = fakePool({
    handler: (sql) =>
      /^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) || sql.includes('set_config') ? [] : handler(sql),
  });
  return { pool, log: calls };
}

const store = (): SharedObjectStore => ({
  put: vi.fn(() => Promise.resolve()),
  delete: vi.fn(() => Promise.resolve()),
});

/** The release upserts of a run, with what had run before each. */
const releases = (log: Call[]): { params: unknown[]; locked: boolean; committed: boolean }[] =>
  log.flatMap((l, i) =>
    l.sql.includes('computer.shared_object_release')
      ? [
          {
            params: l.params,
            locked: log.slice(0, i).some((p) => p.sql.includes('pg_advisory_xact_lock')),
            committed: log.slice(0, i).some((p) => p.sql === 'COMMIT'),
          },
        ]
      : [],
  );

describe('release rows', () => {
  it('an overwrite releases the old object key under the tenant lock, before the commit', async () => {
    const { pool, log } = scripted((sql) => {
      if (sql.includes('FOR UPDATE')) return [existing(`${A}/old`)];
      if (sql.startsWith('UPDATE computer.shared_file')) return [existing(`${A}/new`)];
      return sql.includes('SELECT EXISTS') ? [{ used: true }] : undefined;
    });
    await putSharedFile(
      { pool, store: store() },
      { userId: A, path: 'docs/a.txt', body, actor: user },
    );
    expect(releases(log)).toEqual([{ params: [A, `${A}/old`], locked: true, committed: false }]);
    const sql = log.find((l) => l.sql.includes('shared_object_release'))?.sql ?? '';
    expect(sql).toContain('ON CONFLICT (user_id, object_key) DO UPDATE');
    expect(sql).toContain('clock_timestamp()');
    // The window comes from the column default (migration 0306), so the upsert moves it on a
    // repeated release but never passes a value for it.
    expect(sql).toContain('delete_after = EXCLUDED.delete_after');
    expect(sql).not.toMatch(/INSERT INTO[^)]*delete_after/);
    expect(log.at(-1)?.sql).toBe('COMMIT');
  });

  it('a create releases nothing, and a refused or failed overwrite rolls its release back', async () => {
    const created = scripted((sql) => {
      if (sql.includes('FOR UPDATE')) return [];
      return sql.startsWith('INSERT INTO computer.shared_file')
        ? [existing(`${A}/new`)]
        : undefined;
    });
    await putSharedFile(
      { pool: created.pool, store: store() },
      { userId: A, path: 'a', body, actor: user },
    );
    expect(releases(created.log)).toEqual([]);

    const stale = scripted((sql) => (sql.includes('FOR UPDATE') ? [existing(`${A}/old`)] : []));
    await expect(
      putSharedFile(
        { pool: stale.pool, store: store() },
        { userId: A, path: 'a', body, actor: user, expectedVersion: 5 },
      ),
    ).rejects.toBeInstanceOf(SharedFileConflictError);
    expect(releases(stale.log)).toEqual([]);

    const failing = scripted((sql) => {
      if (sql.includes('FOR UPDATE')) return [existing(`${A}/old`)];
      if (sql.startsWith('UPDATE computer.shared_file')) return [existing(`${A}/new`)];
      return sql.includes('INSERT INTO event_log.event') ? new Error('denied') : undefined;
    });
    await expect(
      putSharedFile(
        { pool: failing.pool, store: store() },
        { userId: A, path: 'a', body, actor: user },
      ),
    ).rejects.toThrow('denied');
    expect(failing.log.at(-1)?.sql).toBe('ROLLBACK');
    expect(failing.log.some((l) => l.sql === 'COMMIT')).toBe(false);
  });

  it('a delete releases the key under the tenant lock, also a content-addressed one', async () => {
    const vmKey = `shared/${A}/${agent}/${'ab'.repeat(32)}`;
    for (const objectKey of [`${A}/old`, vmKey]) {
      const { pool, log } = scripted((sql) => {
        if (sql.includes('FOR UPDATE')) return [existing(objectKey)];
        return sql.includes('SELECT EXISTS') ? [{ used: false }] : [];
      });
      await deleteSharedFile(
        { pool, store: store() },
        { userId: A, path: 'docs/a.txt', actor: user },
      );
      expect(releases(log)).toEqual([{ params: [A, objectKey], locked: true, committed: false }]);
    }
  });

  it('a refused delete releases nothing', async () => {
    const stale = scripted((sql) => (sql.includes('FOR UPDATE') ? [existing(`${A}/old`)] : []));
    await expect(
      deleteSharedFile(
        { pool: stale.pool, store: store() },
        { userId: A, path: 'docs/a.txt', actor: user, expectedVersion: 9 },
      ),
    ).rejects.toBeInstanceOf(SharedFileConflictError);
    expect(releases(stale.log)).toEqual([]);
  });
});
