/**
 * Permanent agent delete against real Postgres (#1430 D1): the agent's own shared folder goes
 * through the normal release path in the cleanup transaction. The registry, memory-engine and
 * computer clients are stubs; the pool is the production login pool (the delete switches to
 * `platform_api_files` itself). Needs a Postgres (`DATABASE_URL`, migrated on start); skipped
 * cleanly without it.
 */
import type { ServerResponse } from 'node:http';
import { createPool, migrate, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { deleteAgentPermanently } from './agent-delete.js';
import type { AgentDeleteDeps } from './agent-delete.js';

const databaseUrl = process.env.DATABASE_URL;
const SHA = 'a'.repeat(64);
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 7;
const HTTP_NO_CONTENT = 204;
const HTTP_CONFLICT = 409;
const FILE_SQL = `INSERT INTO computer.shared_file
  (id, user_id, path, object_key, size_bytes, sha256, updated_by)
  VALUES ($1, $2, $3, $4, 1, $5, 'test')`;

interface Sent {
  status: number;
  body: string;
}

function fakeRes(): { res: ServerResponse; sent: Sent } {
  const sent: Sent = { status: 0, body: '' };
  const res = {
    writeHead(status: number) {
      sent.status = status;
      return res;
    },
    setHeader() {
      return res;
    },
    end(body?: string) {
      sent.body = body ?? '';
      return res;
    },
  } as unknown as ServerResponse;
  return { res, sent };
}

/** A fresh ULID (a lead character of 0 keeps it inside 128 bits). */
const newId = (): string => `0${ulid().slice(1)}`;

describe.skipIf(databaseUrl === undefined)('deleteAgentPermanently shared files (#1430 D1)', () => {
  let admin: pg.Pool;
  let pool: pg.Pool;

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    pool = createPool(databaseUrl ?? '');
  });
  afterAll(async () => {
    await Promise.all([admin?.end(), pool?.end()]);
  });

  const depsFor = (target: pg.Pool) => {
    const purgeAgent = vi.fn(() => Promise.resolve({}));
    const deps = {
      pool: target,
      agents: {},
      agentAdmin: {
        getAgent: vi.fn(() => Promise.resolve({ status: 'archived' })),
        purgeAgent,
      },
    } as unknown as AgentDeleteDeps;
    return { deps, purgeAgent };
  };

  const addFile = (user: string, path: string, key: string): Promise<void> =>
    withUserContext(admin, user, async (c) => {
      await c.query(FILE_SQL, [newId(), user, path, key, SHA]);
    });

  const state = (user: string) =>
    withUserContext(admin, user, async (c) => {
      const files = await c.query<{ path: string }>(
        'SELECT path FROM computer.shared_file WHERE user_id = $1 ORDER BY path',
        [user],
      );
      const rel = await c.query<{ object_key: string; released_at: Date; delete_after: Date }>(
        `SELECT object_key, released_at, delete_after FROM computer.shared_object_release
         WHERE user_id = $1 ORDER BY object_key`,
        [user],
      );
      return { paths: files.rows.map((r) => r.path), releases: rel.rows };
    });

  it('releases the agent folder keys, leaves a second user and the root alone, deletes nothing now', async () => {
    const [user, other, agent] = [newId(), newId(), newId()];
    const keyA = `${user}/${newId()}`;
    const keyB = `shared/${user}/${agent}/${SHA}`;
    const rootKey = `shared/${user}/${agent}/${'b'.repeat(64)}`;
    const otherKey = `shared/${other}/${agent}/${SHA}`;
    await addFile(user, `agents/${agent}/a.txt`, keyA);
    await addFile(user, `agents/${agent}/b.bin`, keyB);
    await addFile(user, 'root.txt', rootKey);
    await addFile(other, `agents/${agent}/a.txt`, otherKey);
    const t = depsFor(pool);
    const { res, sent } = fakeRes();

    await deleteAgentPermanently(t.deps, user, agent, res);

    expect(sent.status).toBe(HTTP_NO_CONTENT);
    expect(t.purgeAgent).toHaveBeenCalledTimes(1);
    const mine = await state(user);
    expect(mine.paths).toEqual(['root.txt']);
    expect(mine.releases.map((r) => r.object_key)).toEqual([keyA, keyB].sort());
    // Nothing is deleted before the window: every release is due in about 7 days, none now.
    for (const r of mine.releases) {
      const window = r.delete_after.getTime() - r.released_at.getTime();
      expect(Math.abs(window - WINDOW_DAYS * DAY_MS)).toBeLessThan(1000);
      expect(r.delete_after.getTime()).toBeGreaterThan(Date.now() + (WINDOW_DAYS - 1) * DAY_MS);
    }
    const due = await admin.query<{ user_id: string }>(
      'SELECT user_id FROM computer.users_with_due_releases(1000)',
    );
    expect(due.rows.map((r) => r.user_id)).not.toContain(user);
    const theirs = await state(other);
    expect(theirs.paths).toEqual([`agents/${agent}/a.txt`]);
    expect(theirs.releases).toEqual([]);
  });

  it('answers 409 and leaves the folder alone when the agent was unarchived after the first check', async () => {
    const [user, agent] = [newId(), newId()];
    await addFile(user, `agents/${agent}/a.txt`, `${user}/${newId()}`);
    await withUserContext(admin, user, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `ad-${user}`,
      ]);
      await c.query("INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')", [
        agent,
        user,
      ]);
    });
    // The stubbed registry says archived (the first check); the database says active.
    const t = depsFor(pool);
    const { res, sent } = fakeRes();

    await deleteAgentPermanently(t.deps, user, agent, res);

    expect(sent.status).toBe(HTTP_CONFLICT);
    expect(sent.body).toContain('not_archived');
    expect(t.purgeAgent).not.toHaveBeenCalled();
    const after = await state(user);
    expect(after.paths).toEqual([`agents/${agent}/a.txt`]);
    expect(after.releases).toEqual([]);
  });

  it('rolls the file rows and the releases back when a later cleanup step fails', async () => {
    const [user, agent] = [newId(), newId()];
    await addFile(user, `agents/${agent}/a.txt`, `${user}/${newId()}`);
    // Fail the room-membership step, which runs after the shared-folder release in the same
    // transaction.
    const failing = createPool(databaseUrl ?? '');
    const connect = failing.connect.bind(failing) as () => Promise<pg.PoolClient>;
    (failing as unknown as { connect: unknown }).connect = async () => {
      const client = await connect();
      const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
      (client as unknown as { query: unknown }).query = (text: unknown, ...rest: unknown[]) =>
        typeof text === 'string' && text.includes('DELETE FROM runtime.room_member')
          ? Promise.reject(new Error('boom'))
          : query(text, ...rest);
      return client;
    };
    const t = depsFor(failing);
    const { res, sent } = fakeRes();

    await deleteAgentPermanently(t.deps, user, agent, res);
    await failing.end();

    expect(sent.status).toBeGreaterThanOrEqual(500);
    expect(t.purgeAgent).not.toHaveBeenCalled();
    const after = await state(user);
    expect(after.paths).toEqual([`agents/${agent}/a.txt`]);
    expect(after.releases).toEqual([]);

    // A retry on the real pool finishes the delete.
    const retry = depsFor(pool);
    const done = fakeRes();
    await deleteAgentPermanently(retry.deps, user, agent, done.res);
    expect(done.sent.status).toBe(HTTP_NO_CONTENT);
    expect((await state(user)).paths).toEqual([]);
    expect((await state(user)).releases).toHaveLength(1);
  });
});
