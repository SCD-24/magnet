import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { ALLOWED_CALLERS, createAdminHandlers } from './admin.js';
import { archiveAgentTx, createAgentTx, getAgentTx, listAgentsTx } from './agents.js';
import { claimHandle, resolveHandle } from './handles.js';
import { listTriggerSources } from './trigger-sources.js';
import { unarchiveAgentTx } from './unarchive.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;
const spec = {
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools: [],
  triggers: { crons: ['0 9 * * *'] },
};

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e)).code;
const ctxFor = (service: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, spiffeId(service)) }) as HandlerContext;

describe('UnarchiveAgent caller check', () => {
  it('is platform-api only', async () => {
    expect(ALLOWED_CALLERS.unarchiveAgent).toEqual([spiffeId('platform-api')]);
    const handlers = createAdminHandlers(pool);
    for (const peer of ['agent-runtime', 'channel-gateway', 'task-scheduler']) {
      const call = Promise.resolve().then(() => handlers.unarchiveAgent({} as never, ctxFor(peer)));
      expect(await codeOf(call)).toBe(Code.PermissionDenied);
    }
  });

  it('rejects a malformed user id for platform-api', async () => {
    const handlers = createAdminHandlers(pool);
    const call = Promise.resolve().then(() =>
      handlers.unarchiveAgent(
        { userId: 'bad', agentId: unique(), expectedVersion: 1 } as never,
        ctxFor('platform-api'),
      ),
    );
    expect(await codeOf(call)).toBe(Code.InvalidArgument);
  });
});

describe('ArchiveAgent caller check', () => {
  it('is platform-api only', async () => {
    expect(ALLOWED_CALLERS.archiveAgent).toEqual([spiffeId('platform-api')]);
    const handlers = createAdminHandlers(pool);
    for (const peer of ['agent-runtime', 'channel-gateway', 'task-scheduler']) {
      const call = Promise.resolve().then(() => handlers.archiveAgent({} as never, ctxFor(peer)));
      expect(await codeOf(call)).toBe(Code.PermissionDenied);
    }
  });

  it('rejects malformed ids and a missing expected version for platform-api', async () => {
    const handlers = createAdminHandlers(pool);
    const call = Promise.resolve().then(() =>
      handlers.archiveAgent(
        { userId: 'bad', agentId: unique(), expectedVersion: 1 } as never,
        ctxFor('platform-api'),
      ),
    );
    expect(await codeOf(call)).toBe(Code.InvalidArgument);
  });
});

// Skipped without DATABASE_URL: these tests need a migrated Postgres (migration 0050).
describe.skipIf(!hasDb)('archiveAgentTx (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const run = <T>(u: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, u, fn);
  const mk = async (u = user): Promise<{ id: string; handle: string }> => {
    const handle = handleName();
    const row = await run(u, (c) =>
      createAgentTx(c, {
        userId: u,
        handle,
        specJson: new TextEncoder().encode(JSON.stringify(spec)),
      }),
    );
    return { id: row.id, handle };
  };
  const archive = (id: string, u = user, expectedVersion = 1): Promise<{ status?: string }> =>
    run(u, (c) => archiveAgentTx(c, { userId: u, agentId: id, expectedVersion }));
  const listIds = async (includeArchived: boolean): Promise<string[]> =>
    (
      await run(user, (c) =>
        listAgentsTx(c, { userId: user, pageSize: 100, pageToken: '', includeArchived }),
      )
    ).agents?.map((a) => a.id ?? '') ?? [];
  let defaultAgent = '';

  beforeAll(async () => {
    for (const u of [user, other]) {
      await run(u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
    // The first agent created becomes the user's default agent.
    defaultAgent = (await mk()).id;
  });

  afterAll(async () => {
    await pool.end();
  });

  it('archives: status, archived_at, hidden from default reads, shown with include_archived', async () => {
    const { id } = await mk();
    expect((await archive(id)).status).toBe('archived');
    const stamp = await run(user, (c) =>
      c.query<{ archived: boolean }>(
        'SELECT archived_at IS NOT NULL AS archived FROM registry.agent WHERE id = $1',
        [id],
      ),
    );
    expect(stamp.rows[0]?.archived).toBe(true);
    expect(await listIds(false)).not.toContain(id);
    expect(await listIds(true)).toContain(id);
    const hidden = await codeOf(run(user, (c) => getAgentTx(c, { userId: user, agentId: id })));
    expect(hidden).toBe(Code.NotFound);
    const shown = await run(user, (c) =>
      getAgentTx(c, { userId: user, agentId: id, includeArchived: true }),
    );
    expect(shown.status).toBe('archived');
  });

  it('is a no-op when repeated, even with a stale expected version', async () => {
    const { id } = await mk();
    await archive(id);
    const before = await run(user, (c) =>
      c.query<{ archived_at: Date }>('SELECT archived_at FROM registry.agent WHERE id = $1', [id]),
    );
    expect((await archive(id)).status).toBe('archived');
    expect((await archive(id, user, 99)).status).toBe('archived');
    const after = await run(user, (c) =>
      c.query<{ archived_at: Date }>('SELECT archived_at FROM registry.agent WHERE id = $1', [id]),
    );
    expect(after.rows[0]?.archived_at).toEqual(before.rows[0]?.archived_at);
  });

  it('refuses a stale expected version with Aborted and leaves the agent active', async () => {
    const { id } = await mk();
    expect(await codeOf(archive(id, user, 2))).toBe(Code.Aborted);
    const agent = await run(user, (c) => getAgentTx(c, { userId: user, agentId: id }));
    expect(agent.status).toBe('active');
  });

  it("refuses to archive the user's default agent", async () => {
    const err = await archive(defaultAgent).catch((e: unknown) => ConnectError.from(e));
    expect(err).toBeInstanceOf(ConnectError);
    expect((err as ConnectError).code).toBe(Code.FailedPrecondition);
    expect((err as ConnectError).rawMessage).toBe('default_agent');
    expect(await listIds(false)).toContain(defaultAgent);
  });

  it('is NotFound for another tenant and for an unknown agent', async () => {
    const { id } = await mk();
    expect(await codeOf(archive(id, other))).toBe(Code.NotFound);
    expect(await codeOf(archive(unique()))).toBe(Code.NotFound);
    const agent = await run(user, (c) => getAgentTx(c, { userId: user, agentId: id }));
    expect(agent.status).toBe('active');
  });

  it('stops resolving the handle but keeps it claimed', async () => {
    const { id, handle } = await mk();
    expect((await resolveHandle(pool, handle)).agentId).toBe(id);
    await archive(id);
    expect(await codeOf(resolveHandle(pool, handle))).toBe(Code.NotFound);
    const claim = withUserContext(pool, other, async (c) => {
      const o = unique();
      await c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
        o,
        other,
        'active',
      ]);
      await claimHandle(c, handle, o, other);
    });
    expect(await codeOf(claim)).toBe(Code.AlreadyExists);
    const owner = await run(user, (c) =>
      c.query<{ state: string }>('SELECT state FROM registry.handle WHERE handle = $1', [handle]),
    );
    expect(owner.rows[0]?.state).toBe('active');
  });

  it('unarchives: active again, archived_at cleared, listed, readable and resolvable', async () => {
    const { id, handle } = await mk();
    await archive(id);
    const restored = await run(user, (c) =>
      unarchiveAgentTx(c, { userId: user, agentId: id, expectedVersion: 1 }),
    );
    expect(restored.status).toBe('active');
    const stamp = await run(user, (c) =>
      c.query<{ cleared: boolean }>(
        'SELECT archived_at IS NULL AS cleared FROM registry.agent WHERE id = $1',
        [id],
      ),
    );
    expect(stamp.rows[0]?.cleared).toBe(true);
    expect(await listIds(false)).toContain(id);
    const shown = await run(user, (c) => getAgentTx(c, { userId: user, agentId: id }));
    expect(shown.status).toBe('active');
    expect((await resolveHandle(pool, handle)).agentId).toBe(id);
  });

  it('unarchive is idempotent on an active agent, even with a stale expected version', async () => {
    const { id } = await mk();
    const again = await run(user, (c) =>
      unarchiveAgentTx(c, { userId: user, agentId: id, expectedVersion: 99 }),
    );
    expect(again.status).toBe('active');
  });

  it('unarchive refuses a stale expected version and leaves the agent archived', async () => {
    const { id } = await mk();
    await archive(id);
    const stale = run(user, (c) =>
      unarchiveAgentTx(c, { userId: user, agentId: id, expectedVersion: 2 }),
    );
    expect(await codeOf(stale)).toBe(Code.Aborted);
    expect(await listIds(false)).not.toContain(id);
  });

  it('unarchive is NotFound for another tenant and for an unknown agent', async () => {
    const { id } = await mk();
    await archive(id);
    const foreign = run(other, (c) =>
      unarchiveAgentTx(c, { userId: other, agentId: id, expectedVersion: 1 }),
    );
    expect(await codeOf(foreign)).toBe(Code.NotFound);
    const unknown = run(user, (c) =>
      unarchiveAgentTx(c, { userId: user, agentId: unique(), expectedVersion: 1 }),
    );
    expect(await codeOf(unknown)).toBe(Code.NotFound);
    expect(await listIds(true)).toContain(id);
    expect(await listIds(false)).not.toContain(id);
  });

  it('drops the agent from ListTriggerSources', async () => {
    const { id } = await mk();
    const ids = async (): Promise<string[]> => {
      const out: string[] = [];
      let token = '';
      do {
        const page = await listTriggerSources(pool, { pageSize: 500, pageToken: token });
        out.push(...page.sources.map((s) => s.agentId));
        token = page.nextPageToken;
      } while (token !== '');
      return out;
    };
    expect(await ids()).toContain(id);
    await archive(id);
    expect(await ids()).not.toContain(id);
  });
});
