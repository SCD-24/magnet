import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SHARED_FILE_BYTES,
  SharedFileConflictError,
  SharedFileNotFoundError,
  SharedFileTooLargeError,
  deleteSharedFile,
  listSharedFiles,
  moveSharedFile,
  putSharedFile,
  putSharedFileDetailed,
  type SharedObjectStore,
} from './shared-files.js';
import { SharedPathError } from './shared-path.js';
import { A, fixture } from './__fixtures__/db.js';
import { fakePool } from './testing/index.js';

const agent = fixture('A1');
const FILE_ID = fixture('F1');

type Row = Record<string, unknown>;
type Handler = (sql: string, params: unknown[]) => Row[] | Error | undefined;

const existing = (version: number, path = 'docs/a.txt'): Row => ({
  id: FILE_ID,
  user_id: A,
  path,
  object_key: `${A}/old`,
  size_bytes: 3,
  content_type: 'text/plain',
  sha256: 'a'.repeat(64),
  version,
  updated_by: 'platform-api',
  created_at: new Date(0),
  updated_at: new Date(0),
});

/** Scripted pool: transaction control and set_config succeed; `handler` answers the rest. */
function scriptedPool(handler: Handler): {
  pool: pg.Pool;
  log: { sql: string; params: unknown[] }[];
} {
  const { pool, calls } = fakePool({
    handler: (sql, params) =>
      /^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) || sql.includes('set_config')
        ? []
        : handler(sql, params),
  });
  vi.spyOn(pool, 'connect');
  return { pool, log: calls };
}

const events = (log: { sql: string; params: unknown[] }[]): unknown[][] =>
  log.filter((l) => l.sql.includes('INSERT INTO event_log.event')).map((l) => l.params);

let store: SharedObjectStore & { put: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };

beforeEach(() => {
  store = {
    put: vi.fn(() => Promise.resolve()),
    delete: vi.fn(() => Promise.resolve()),
  };
});

const body = new TextEncoder().encode('abc');

describe('putSharedFile', () => {
  it('rejects bad paths and oversized bodies before touching the database', async () => {
    const { pool } = scriptedPool(() => []);
    await expect(
      putSharedFile({ pool, store }, { userId: A, path: '../x', body, actor: { kind: 'user' } }),
    ).rejects.toBeInstanceOf(SharedPathError);
    await expect(
      putSharedFile(
        { pool, store },
        {
          userId: A,
          path: 'big',
          body: new Uint8Array(MAX_SHARED_FILE_BYTES + 1),
          actor: { kind: 'user' },
        },
      ),
    ).rejects.toBeInstanceOf(SharedFileTooLargeError);
    expect(pool.connect).not.toHaveBeenCalled();
    expect(store.put).not.toHaveBeenCalled();
  });

  it('creates a file: uploads, inserts version 1, audits as a user', async () => {
    const { pool, log } = scriptedPool((sql) => {
      if (sql.includes('FOR UPDATE')) return [];
      if (sql.startsWith('INSERT INTO computer.shared_file')) return [existing(1)];
      return undefined;
    });
    const { file, created } = await putSharedFileDetailed(
      { pool, store },
      { userId: A, path: 'docs/a.txt', body, contentType: 'text/plain', actor: { kind: 'user' } },
    );
    expect(file.version).toBe(1);
    expect(created).toBe(true);
    expect(store.put).toHaveBeenCalledTimes(1);
    expect(store.put.mock.calls[0]?.[0]).toMatch(new RegExp(`^${A}/`));
    expect(store.delete).not.toHaveBeenCalled();
    const [event] = events(log);
    expect(event?.[2]).toBe('shared_file.created');
    expect(event?.slice(4)).toEqual([A, 'platform-api', 'user']);
    expect(log.at(-1)?.sql).toBe('COMMIT');
  });

  it('replaces a file: bumps the version, audits as an untrusted agent, drops the old object', async () => {
    const { pool, log } = scriptedPool((sql) => {
      if (sql.includes('FOR UPDATE')) return [existing(1)];
      if (sql.startsWith('UPDATE computer.shared_file')) return [existing(2)];
      if (sql.includes('SELECT EXISTS')) return [{ used: false }];
      return undefined;
    });
    const { file, created } = await putSharedFileDetailed(
      { pool, store },
      {
        userId: A,
        path: 'docs/a.txt',
        body,
        actor: { kind: 'agent', agentId: agent },
        expectedVersion: 1,
      },
    );
    expect(file.version).toBe(2);
    expect(created).toBe(false);
    const [event] = events(log);
    expect(event?.[0]).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(event?.[1]).toBe(agent);
    expect(event?.[2]).toBe('shared_file.updated');
    expect(event?.slice(4)).toEqual([A, `agent:${agent}`, 'untrusted']);
    expect(store.delete).toHaveBeenCalledWith(`${A}/old`);
  });

  it('refuses a stale expectedVersion without auditing and removes the upload', async () => {
    const { pool, log } = scriptedPool((sql) => (sql.includes('FOR UPDATE') ? [existing(3)] : []));
    await expect(
      putSharedFile(
        { pool, store },
        { userId: A, path: 'docs/a.txt', body, actor: { kind: 'user' }, expectedVersion: 2 },
      ),
    ).rejects.toMatchObject({
      name: 'SharedFileConflictError',
      actualVersion: 3,
      path: 'docs/a.txt',
    });
    expect(store.delete).toHaveBeenCalledWith(store.put.mock.calls[0]?.[0]);
    expect(store.delete).not.toHaveBeenCalledWith(`${A}/old`);
    expect(events(log)).toEqual([]);
    expect(log.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('treats expectedVersion 0 as create-only', async () => {
    const { pool } = scriptedPool((sql) => (sql.includes('FOR UPDATE') ? [existing(1)] : []));
    await expect(
      putSharedFile(
        { pool, store },
        { userId: A, path: 'docs/a.txt', body, actor: { kind: 'user' }, expectedVersion: 0 },
      ),
    ).rejects.toBeInstanceOf(SharedFileConflictError);
  });

  it('maps a lost create race (unique violation) to a conflict and removes the new object', async () => {
    const unique = Object.assign(new Error('duplicate'), { code: '23505' });
    const { pool, log } = scriptedPool((sql) => {
      if (sql.includes('FOR UPDATE')) return [];
      if (sql.startsWith('INSERT INTO computer.shared_file')) return unique;
      return undefined;
    });
    await expect(
      putSharedFile(
        { pool, store },
        { userId: A, path: 'docs/a.txt', body, actor: { kind: 'user' }, expectedVersion: 0 },
      ),
    ).rejects.toBeInstanceOf(SharedFileConflictError);
    expect(store.delete).toHaveBeenCalledWith(store.put.mock.calls[0]?.[0]);
    expect(log.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('removes the uploaded object when the audit insert fails, keeping the old one', async () => {
    const { pool } = scriptedPool((sql) => {
      if (sql.includes('FOR UPDATE')) return [existing(1)];
      if (sql.startsWith('UPDATE computer.shared_file')) return [existing(2)];
      if (sql.includes('INSERT INTO event_log.event')) return new Error('denied');
      return undefined;
    });
    await expect(
      putSharedFile(
        { pool, store },
        { userId: A, path: 'docs/a.txt', body, actor: { kind: 'user' } },
      ),
    ).rejects.toThrow('denied');
    expect(store.delete).toHaveBeenCalledTimes(1);
    expect(store.delete).not.toHaveBeenCalledWith(`${A}/old`);
    expect(store.delete).toHaveBeenCalledWith(store.put.mock.calls[0]?.[0]);
  });

  it('rejects an agent id that is not a ULID', async () => {
    const { pool } = scriptedPool(() => []);
    await expect(
      putSharedFile(
        { pool, store },
        { userId: A, path: 'a', body, actor: { kind: 'agent', agentId: 'nope' } },
      ),
    ).rejects.toThrow('agentId must be a ULID');
  });

  it('ignores a failing object delete after commit', async () => {
    store.delete.mockRejectedValue(new Error('s3 down'));
    const { pool } = scriptedPool((sql) => {
      if (sql.includes('FOR UPDATE')) return [existing(1)];
      if (sql.startsWith('UPDATE computer.shared_file')) return [existing(2)];
      if (sql.includes('SELECT EXISTS')) return [{ used: false }];
      return undefined;
    });
    await expect(
      putSharedFile(
        { pool, store },
        { userId: A, path: 'docs/a.txt', body, actor: { kind: 'user' } },
      ),
    ).resolves.toMatchObject({ version: 2 });
  });
});

describe('moveSharedFile', () => {
  it('renames metadata only and audits from/to', async () => {
    const { pool, log } = scriptedPool((sql) => {
      if (sql.includes('FOR UPDATE')) return [existing(1)];
      if (sql.startsWith('UPDATE computer.shared_file')) return [existing(2, 'docs/b.txt')];
      return undefined;
    });
    const moved = await moveSharedFile(
      { pool, store },
      { userId: A, from: 'docs/a.txt', to: 'docs/b.txt', actor: { kind: 'user' } },
    );
    expect(moved).toMatchObject({ path: 'docs/b.txt', version: 2 });
    expect(store.put).not.toHaveBeenCalled();
    expect(store.delete).not.toHaveBeenCalled();
    const [event] = events(log);
    expect(event?.[2]).toBe('shared_file.moved');
    expect(JSON.parse(String(event?.[3]))).toEqual({
      from: 'docs/a.txt',
      to: 'docs/b.txt',
      version: 2,
    });
  });

  it('reports a missing source, a stale version and an occupied destination', async () => {
    const missing = scriptedPool(() => []);
    await expect(
      moveSharedFile(
        { pool: missing.pool, store },
        { userId: A, from: 'a', to: 'b', actor: { kind: 'user' } },
      ),
    ).rejects.toBeInstanceOf(SharedFileNotFoundError);

    const stale = scriptedPool((sql) => (sql.includes('FOR UPDATE') ? [existing(5)] : []));
    await expect(
      moveSharedFile(
        { pool: stale.pool, store },
        { userId: A, from: 'docs/a.txt', to: 'b', actor: { kind: 'user' }, expectedVersion: 4 },
      ),
    ).rejects.toBeInstanceOf(SharedFileConflictError);

    const unique = Object.assign(new Error('duplicate'), { code: '23505' });
    const taken = scriptedPool((sql) => {
      if (sql.includes('FOR UPDATE')) return [existing(1)];
      if (sql.startsWith('UPDATE')) return unique;
      return undefined;
    });
    await expect(
      moveSharedFile(
        { pool: taken.pool, store },
        { userId: A, from: 'docs/a.txt', to: 'b', actor: { kind: 'user' } },
      ),
    ).rejects.toMatchObject({ name: 'SharedFileConflictError', path: 'b' });
  });

  it('is a no-op when source and destination are the same path', async () => {
    const { pool, log } = scriptedPool((sql) => (sql.includes('FOR UPDATE') ? [existing(1)] : []));
    const file = await moveSharedFile(
      { pool, store },
      { userId: A, from: 'docs/a.txt', to: 'docs/a.txt', actor: { kind: 'user' } },
    );
    expect(file.version).toBe(1);
    expect(events(log)).toEqual([]);
  });
});

describe('deleteSharedFile', () => {
  it('deletes the row, audits, then removes the object after commit', async () => {
    const { pool, log } = scriptedPool((sql) => {
      if (sql.includes('FOR UPDATE')) return [existing(2)];
      return sql.includes('SELECT EXISTS') ? [{ used: false }] : [];
    });
    const gone = await deleteSharedFile(
      { pool, store },
      { userId: A, path: 'docs/a.txt', actor: { kind: 'user' }, expectedVersion: 2 },
    );
    expect(gone.version).toBe(2);
    expect(events(log)[0]?.[2]).toBe('shared_file.deleted');
    expect(store.delete).toHaveBeenCalledWith(`${A}/old`);
  });

  // #1430: the two kinds of object are treated differently today. This test pins that difference
  // (and the documented section of docs/architecture/agent-computer.md) until retention is unified.
  it('removes the object of a web upload but keeps a content-addressed VM object', async () => {
    const webKey = `${A}/01HZWEBUPLOAD0000000000000`;
    const vmKey = `shared/${A}/${agent}/${'ab'.repeat(32)}`;
    const deleteOne = async (objectKey: string): Promise<void> => {
      const { pool } = scriptedPool((sql) => {
        if (sql.includes('FOR UPDATE')) return [{ ...existing(1), object_key: objectKey }];
        return sql.includes('SELECT EXISTS') ? [{ used: false }] : [];
      });
      await deleteSharedFile(
        { pool, store },
        { userId: A, path: 'docs/a.txt', actor: { kind: 'user' } },
      );
    };
    await deleteOne(webKey);
    expect(store.delete.mock.calls).toEqual([[webKey]]);
    store.delete.mockClear();
    await deleteOne(vmKey);
    expect(store.delete).not.toHaveBeenCalled();
  });

  it('keeps the object when the transaction fails or the version is stale', async () => {
    const stale = scriptedPool((sql) => (sql.includes('FOR UPDATE') ? [existing(2)] : []));
    await expect(
      deleteSharedFile(
        { pool: stale.pool, store },
        { userId: A, path: 'docs/a.txt', actor: { kind: 'user' }, expectedVersion: 1 },
      ),
    ).rejects.toBeInstanceOf(SharedFileConflictError);
    const missing = scriptedPool(() => []);
    await expect(
      deleteSharedFile(
        { pool: missing.pool, store },
        { userId: A, path: 'docs/a.txt', actor: { kind: 'user' } },
      ),
    ).rejects.toBeInstanceOf(SharedFileNotFoundError);
    expect(store.delete).not.toHaveBeenCalled();
  });
});

describe('listSharedFiles', () => {
  it('scopes to the tenant, escapes the folder prefix and clamps the limit', async () => {
    const { pool, log } = scriptedPool(() => [existing(1)]);
    const files = await listSharedFiles(pool, A, {
      folder: 'my_docs/100%',
      after: 'a',
      limit: 9999,
    });
    expect(files).toHaveLength(1);
    const query = log.find((l) => l.sql.includes('FROM computer.shared_file'));
    expect(query?.params).toEqual([A, 'my\\_docs/100\\%/%', 'a', 500]);
    expect(query?.sql).toContain('ORDER BY path COLLATE "C"');
  });

  it('rejects a malformed folder', async () => {
    const { pool } = scriptedPool(() => []);
    await expect(listSharedFiles(pool, A, { folder: '../x' })).rejects.toBeInstanceOf(
      SharedPathError,
    );
  });
});
