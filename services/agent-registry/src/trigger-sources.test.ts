import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ListTriggerSourcesRequestSchema } from '@magnet/guard-proto';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { createAdminHandlers } from './admin.js';
import { createAgentTx } from './agents.js';
import { newId } from './common.js';
import { listTriggerSources } from './trigger-sources.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;
const triggers = { crons: ['0 9 * * *'] };
const spec = {
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools: [],
  triggers,
};

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe('ListTriggerSources caller check', () => {
  it('denies callers other than task-scheduler', async () => {
    const handlers = createAdminHandlers(pool);
    const ctx = {
      values: createContextValues().set(peerSpiffeId, spiffeId('platform-api')),
    } as HandlerContext;
    const err = await Promise.resolve()
      .then(() => handlers.listTriggerSources(create(ListTriggerSourcesRequestSchema), ctx))
      .catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.PermissionDenied);
    expect(spiffeId('task-scheduler')).toContain('task-scheduler');
  });
});

// Skipped without DATABASE_URL: needs a migrated Postgres (migration 0016).
describe.skipIf(!hasDb)('listTriggerSources (requires DATABASE_URL)', () => {
  const users = [unique(), unique()];
  const after = newId();
  const active: string[] = [];
  let archived = '';
  let undeployed = '';
  const mk = async (u: string): Promise<string> =>
    (
      await withUserContext(pool, u, (c) =>
        createAgentTx(c, {
          userId: u,
          handle: handleName(),
          specJson: new TextEncoder().encode(JSON.stringify(spec)),
        }),
      )
    ).id;
  const mutate = (u: string, sql: string, id: string): Promise<unknown> =>
    withUserContext(pool, u, (c) => c.query(sql, [id]));
  const ours = (ids: string[]): string[] => ids.filter((id) => id > after);

  beforeAll(async () => {
    for (const u of users) {
      await withUserContext(pool, u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
    active.push(await mk(users[0]), await mk(users[1]));
    archived = await mk(users[0]);
    undeployed = await mk(users[1]);
    await mutate(
      users[0],
      "UPDATE registry.agent SET status = 'archived', archived_at = now() WHERE id = $1",
      archived,
    );
    await mutate(
      users[1],
      'UPDATE registry.agent SET active_definition_version = NULL WHERE id = $1',
      undeployed,
    );
  });

  afterAll(async () => {
    await pool.end();
  });

  it('returns active agents of both users, excluding inactive and undeployed', async () => {
    const res = await listTriggerSources(pool, { pageSize: 500, pageToken: after });
    const mine = res.sources.filter((s) => ours([s.agentId]).length > 0);
    expect(mine.map((s) => s.agentId)).toEqual(expect.arrayContaining(active));
    expect(mine.map((s) => s.agentId)).not.toContain(archived);
    expect(mine.map((s) => s.agentId)).not.toContain(undeployed);
    const first = mine.find((s) => s.agentId === active[0]);
    expect(first).toMatchObject({ userId: users[0], definitionVersion: 1 });
    expect(JSON.parse(new TextDecoder().decode(first?.triggersJson))).toEqual(triggers);
  });

  it('paginates with next_page_token', async () => {
    const p1 = await listTriggerSources(pool, { pageSize: 1, pageToken: after });
    expect(p1.sources).toHaveLength(1);
    expect(p1.nextPageToken).toBe(p1.sources[0]?.agentId);
    const p2 = await listTriggerSources(pool, { pageSize: 1, pageToken: p1.nextPageToken });
    expect(p2.sources[0]?.agentId).not.toBe(p1.sources[0]?.agentId);
  });

  it('rejects a non-ULID page token', async () => {
    const err = await listTriggerSources(pool, { pageSize: 0, pageToken: 'nope' }).catch(
      (e: unknown) => e,
    );
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
  });
});
