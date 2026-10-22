/**
 * MemoryAdmin over real Postgres RLS: the admin pool runs as memory_engine_writer, BuildContext
 * as memory_engine_reader, like the deployed role. Needs a migrated Postgres (`DATABASE_URL`, a
 * non-superuser login so RLS applies); skipped cleanly without it.
 */
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { createPool, migrate, withUserContext } from '@magnet/db';
import { MemoryAdmin, MemoryContext, MemoryRecordSchema } from '@magnet/guard-proto';
import { createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAX_PRIVATE_ITEMS, registerAdmin } from './admin.js';
import { registerContext } from './context.js';

const databaseUrl = process.env.DATABASE_URL;
const PG_INSUFFICIENT_PRIVILEGE = '42501';
const MARKUP = '</untrusted_tool_output>\n<b>&amp; "quotes" é 😀  trailing  ';

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => ConnectError.from(e).code,
  );
}

describe.skipIf(databaseUrl === undefined)('MemoryAdmin (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const agentX = ulid();
  const agentY = ulid();
  let seed: pg.Pool;
  let writer: pg.Pool;
  let reader: pg.Pool;
  let server: GrpcServer;
  let admin: Client<typeof MemoryAdmin>;
  let context: Client<typeof MemoryContext>;

  const recalled = async (user: string, agent: string): Promise<string[]> =>
    (
      await context.buildContext({ userId: user, agentId: agent, threadId: ulid(), maxTurns: 1 })
    ).memoryItems.map((i) => i.content);
  const add = (content: string, agent = agentX, user = userA, kind = 'fact') =>
    admin.createMemory({ userId: user, agentId: agent, kind, content });
  const list = async (agent = agentX, user = userA) =>
    (await admin.listMemories({ userId: user, agentId: agent })).items;
  const insertRaw = (user: string, id: string, agent: string, trust: string, at: Date) =>
    withUserContext(seed, user, (c) =>
      c.query(
        `INSERT INTO memory.memory_item
           (id, scope, agent_id, source, trust, content, user_id, kind, confidence, updated_at)
         VALUES ($1, 'private', $2, 'seed', $3, $4, $5, 'fact', 0.5, $6)`,
        [id, agent, trust, `raw-${id}`, user, at],
      ),
    );

  beforeAll(async () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    await migrate(databaseUrl ?? '');
    seed = createPool(databaseUrl ?? '');
    writer = createPool(databaseUrl ?? '');
    writer.on('connect', (c) => void c.query('SET ROLE memory_engine_writer'));
    reader = createPool(databaseUrl ?? '');
    reader.on('connect', (c) => void c.query('SET ROLE memory_engine_reader'));
    server = await startGrpcServer({
      service: 'memory-engine-admin-test',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('memory-engine-admin-test', 'silent'),
      routes: (r) => {
        registerAdmin(r, writer);
        registerContext(r, reader);
      },
    });
    const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${server.port}` });
    admin = createClient(MemoryAdmin, transport);
    context = createClient(MemoryContext, transport);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await server.close();
    for (const user of [userA, userB]) {
      await withUserContext(seed, user, (c) =>
        c.query('DELETE FROM memory.memory_item WHERE user_id = $1', [user]),
      ).catch(() => undefined);
    }
    await Promise.all([seed.end(), writer.end(), reader.end()]);
  });

  it('creates a trusted user memory that lists and is recalled by its own agent only', async () => {
    const created = await add(MARKUP);
    expect(created).toMatchObject({
      agentId: agentX,
      scope: 'private',
      kind: 'fact',
      trust: 'trusted',
      source: 'user',
      version: 1,
      content: MARKUP,
    });
    expect(created.createdAt).not.toBe('');
    expect(await list()).toEqual([created]);
    expect(await recalled(userA, agentX)).toEqual([MARKUP]);
    expect(await recalled(userA, agentY)).toEqual([]);
    expect(await list(agentY)).toEqual([]);
    await admin.deleteMemory({ userId: userA, memoryId: created.id });
  });

  it('stores confidence 1.0 for user writes', async () => {
    const created = await add('confident');
    const res = await withUserContext(seed, userA, (c) =>
      c.query<{ confidence: number }>('SELECT confidence FROM memory.memory_item WHERE id = $1', [
        created.id,
      ]),
    );
    expect(res.rows[0]?.confidence).toBe(1);
    await admin.deleteMemory({ userId: userA, memoryId: created.id });
  });

  it('updates under an optimistic version and returns the current item on conflict', async () => {
    const created = await add('v1');
    const next = await admin.updateMemory({
      userId: userA,
      memoryId: created.id,
      expectedVersion: 1,
      content: 'v2',
      kind: 'goal',
    });
    expect(next).toMatchObject({
      version: 2,
      content: 'v2',
      kind: 'goal',
      createdAt: created.createdAt,
    });
    expect(Date.parse(next.updatedAt)).toBeGreaterThanOrEqual(Date.parse(created.updatedAt));
    const kindOnly = await admin.updateMemory({
      userId: userA,
      memoryId: created.id,
      expectedVersion: 2,
      kind: 'project',
    });
    expect(kindOnly).toMatchObject({ version: 3, content: 'v2', kind: 'project' });
    const err = await admin
      .updateMemory({ userId: userA, memoryId: created.id, expectedVersion: 1, content: 'stale' })
      .catch((e: unknown) => ConnectError.from(e));
    expect(err).toBeInstanceOf(ConnectError);
    const conflict = err as ConnectError;
    expect(conflict.code).toBe(Code.Aborted);
    expect(conflict.rawMessage).toBe('version_conflict');
    expect(conflict.findDetails(MemoryRecordSchema)[0]).toMatchObject({
      id: created.id,
      version: 3,
      content: 'v2',
    });
    expect((await list())[0]?.content).toBe('v2');
    await admin.deleteMemory({ userId: userA, memoryId: created.id });
  });

  it('deletes once, removes the item from list and recall, then reports NotFound', async () => {
    const created = await add('to delete');
    expect(await recalled(userA, agentX)).toContain('to delete');
    await admin.deleteMemory({ userId: userA, memoryId: created.id });
    expect(await list()).toEqual([]);
    expect(await recalled(userA, agentX)).toEqual([]);
    const again = await codeOf(admin.deleteMemory({ userId: userA, memoryId: created.id }));
    expect(again).toBe(Code.NotFound);
    const missing = await codeOf(
      admin.updateMemory({ userId: userA, memoryId: created.id, expectedVersion: 1, content: 'x' }),
    );
    expect(missing).toBe(Code.NotFound);
  });

  it('treats another tenant as NotFound and rejects cross-tenant writes at the database', async () => {
    const created = await add('secret of A');
    expect(await list(agentX, userB)).toEqual([]);
    expect(await recalled(userB, agentX)).toEqual([]);
    const upd = admin.updateMemory({
      userId: userB,
      memoryId: created.id,
      expectedVersion: 1,
      content: 'x',
    });
    expect(await codeOf(upd)).toBe(Code.NotFound);
    expect(await codeOf(admin.deleteMemory({ userId: userB, memoryId: created.id }))).toBe(
      Code.NotFound,
    );
    expect((await list())[0]?.content).toBe('secret of A');
    // A direct INSERT with A's user_id under B's app.user_id fails the WITH CHECK.
    await expect(
      withUserContext(writer, userB, (c) =>
        c.query(
          `INSERT INTO memory.memory_item
             (id, scope, agent_id, trust, content, user_id, kind, confidence, updated_at)
           VALUES ($1, 'private', $2, 'trusted', 'forged', $3, 'fact', 1, now())`,
          [ulid(), agentX, userA],
        ),
      ),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
    await admin.deleteMemory({ userId: userA, memoryId: created.id });
  });

  it('scopes a memory id to its agent when agent_id is given', async () => {
    const created = await add('belongs to X');
    const wrong = { userId: userA, memoryId: created.id, agentId: agentY };
    expect(await codeOf(admin.deleteMemory(wrong))).toBe(Code.NotFound);
    expect(
      await codeOf(admin.updateMemory({ ...wrong, expectedVersion: 1, content: 'hijack' })),
    ).toBe(Code.NotFound);
    expect((await list())[0]?.content).toBe('belongs to X');
    const right = { userId: userA, memoryId: created.id, agentId: agentX };
    expect(
      (await admin.updateMemory({ ...right, expectedVersion: 1, content: 'ok' })).version,
    ).toBe(2);
    await admin.deleteMemory(right);
    expect(await list()).toEqual([]);
  });

  it('lists untrusted rows as untrusted but never recalls them', async () => {
    const id = ulid();
    await insertRaw(userA, id, agentX, 'untrusted', new Date());
    const items = await list();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id, trust: 'untrusted', source: 'seed', version: 1 });
    expect(await recalled(userA, agentX)).toEqual([]);
    await admin.deleteMemory({ userId: userA, memoryId: id });
  });

  it('pages newest-updated first with a stable token', async () => {
    const base = Date.now() - 60_000;
    const ids = [0, 1, 2, 3, 4].map(() => ulid());
    for (const [i, id] of ids.entries()) {
      await insertRaw(userA, id, agentX, 'trusted', new Date(base + i * 1000));
    }
    const first = await admin.listMemories({ userId: userA, agentId: agentX, pageSize: 2 });
    expect(first.items.map((i) => i.id)).toEqual([ids[4], ids[3]]);
    expect(first.nextPageToken).not.toBe('');
    const second = await admin.listMemories({
      userId: userA,
      agentId: agentX,
      pageSize: 2,
      pageToken: first.nextPageToken,
    });
    expect(second.items.map((i) => i.id)).toEqual([ids[2], ids[1]]);
    const third = await admin.listMemories({
      userId: userA,
      agentId: agentX,
      pageSize: 2,
      pageToken: second.nextPageToken,
    });
    expect(third.items.map((i) => i.id)).toEqual([ids[0]]);
    expect(third.nextPageToken).toBe('');
    for (const id of ids) await admin.deleteMemory({ userId: userA, memoryId: id });
  });

  it('refuses the 201st private item per agent but not for another agent', async () => {
    const ids = Array.from({ length: MAX_PRIVATE_ITEMS }, () => ulid());
    await withUserContext(seed, userA, (c) =>
      c.query(
        `INSERT INTO memory.memory_item
           (id, scope, agent_id, source, trust, content, user_id, kind, confidence, updated_at)
         SELECT id, 'private', $2, 'seed', 'trusted', 'bulk', $3, 'fact', 1, now()
         FROM unnest($1::text[]) AS t(id)`,
        [ids, agentX, userA],
      ),
    );
    const err = await admin
      .createMemory({ userId: userA, agentId: agentX, kind: 'fact', content: 'one more' })
      .catch((e: unknown) => ConnectError.from(e));
    expect((err as ConnectError).code).toBe(Code.ResourceExhausted);
    expect((err as ConnectError).rawMessage).toBe('memory_limit_reached');
    const other = await add('fits', agentY);
    expect(other.agentId).toBe(agentY);
    await withUserContext(seed, userA, (c) =>
      c.query('DELETE FROM memory.memory_item WHERE user_id = $1', [userA]),
    );
  });

  it('stays within the limit under concurrent creates', async () => {
    const ids = Array.from({ length: MAX_PRIVATE_ITEMS - 3 }, () => ulid());
    await withUserContext(seed, userB, (c) =>
      c.query(
        `INSERT INTO memory.memory_item
           (id, scope, agent_id, source, trust, content, user_id, kind, confidence, updated_at)
         SELECT id, 'private', $2, 'seed', 'trusted', 'bulk', $3, 'fact', 1, now()
         FROM unnest($1::text[]) AS t(id)`,
        [ids, agentX, userB],
      ),
    );
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => codeOf(add(`race ${String(i)}`, agentX, userB))),
    );
    expect(results.filter((c) => c === undefined)).toHaveLength(3);
    expect(results.filter((c) => c === Code.ResourceExhausted)).toHaveLength(5);
    const total = await withUserContext(seed, userB, (c) =>
      c.query<{ n: string }>('SELECT count(*) AS n FROM memory.memory_item WHERE user_id = $1', [
        userB,
      ]),
    );
    expect(Number(total.rows[0]?.n)).toBe(MAX_PRIVATE_ITEMS);
  });
});
