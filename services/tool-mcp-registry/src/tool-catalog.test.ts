import { createHash } from 'node:crypto';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { MAX_ACTIONS_PER_REF, MAX_REFS, createDescribeTools, modelName } from './tool-catalog.js';
import { createToolsAdmin } from './tools-admin.js';

const logger = { info: () => undefined };
type RefInit = { toolId: string; version: number; actions: string[] };
/** Wrap the handler so tests can pass plain request objects (no `$typeName`). */
const loose =
  (fn: ReturnType<typeof createDescribeTools>) =>
  (req: { userId: string; refs: RefInit[] }, ctx: HandlerContext) =>
    fn(req as unknown as Parameters<typeof fn>[0], ctx);
const ctxOf = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as unknown as HandlerContext;
const runtime = ctxOf(spiffeId('agent-runtime'));
const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  try {
    await p;
  } catch (e) {
    return ConnectError.from(e).code;
  }
  return undefined;
}

describe('modelName', () => {
  it('sanitises, truncates and de-duplicates', () => {
    const used = new Set<string>();
    expect(modelName('My tool__do it', 'a', used)).toBe('My_tool__do_it');
    const long = modelName(`${'x'.repeat(100)}__a`, 'b', used);
    expect(long).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(long.length).toBe(64);
    const dup = modelName('My tool__do it', 'c', used);
    expect(dup).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(dup).not.toBe('My_tool__do_it');
    expect(used.size).toBe(3);
  });
});

describe('modelName collision chains', () => {
  it('keeps names distinct when a suffixed name is already taken', () => {
    const h = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 8);
    const used = new Set<string>();
    const a2 = modelName('foo__bar', 'A@2:bar', used);
    const b = modelName(`foo__bar_${h('A@1:bar')}`, 'B@1:bar', used);
    const a1 = modelName('foo__bar', 'A@1:bar', used);
    expect(new Set([a2, b, a1]).size).toBe(3);
    for (const n of [a2, b, a1]) expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });
});

describe('DescribeTools validation (no DB)', () => {
  const describeTools = loose(createDescribeTools(undefined as unknown as pg.Pool, logger));
  const user = newUlid();

  it('refuses callers other than agent-runtime', async () => {
    const req = { userId: user, refs: [] };
    expect(await codeOf(describeTools(req, ctxOf(spiffeId('platform-api'))))).toBe(
      Code.PermissionDenied,
    );
  });

  it('rejects bad user ids and oversized requests', async () => {
    expect(await codeOf(describeTools({ userId: 'x', refs: [] }, runtime))).toBe(
      Code.InvalidArgument,
    );
    const many = Array.from({ length: MAX_REFS + 1 }, (): RefInit => ({
      toolId: 't',
      version: 1,
      actions: [],
    }));
    expect(await codeOf(describeTools({ userId: user, refs: many }, runtime))).toBe(
      Code.InvalidArgument,
    );
    const actions = Array.from({ length: MAX_ACTIONS_PER_REF + 1 }, (_, i) => `a${i}`);
    const refs = [{ toolId: 't', version: 1, actions }];
    expect(await codeOf(describeTools({ userId: user, refs }, runtime))).toBe(Code.InvalidArgument);
  });

  it('returns nothing without querying when all refs are malformed', async () => {
    const refs = [{ toolId: 'a@b', version: 1, actions: ['x'] }];
    expect(await describeTools({ userId: user, refs }, runtime)).toEqual({ tools: [] });
  });
});

describe.skipIf(!process.env.DATABASE_URL)('DescribeTools against Postgres', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const admin = createToolsAdmin(pool, logger);
  const describeTools = loose(createDescribeTools(pool, logger));
  const user = newUlid();
  const other = newUlid();
  const noPeer = { values: createContextValues() } as unknown as HandlerContext;
  afterAll(async () => {
    await pool.end();
  });

  const schema = {
    actions: {
      fetch: {
        description: 'Fetch a page',
        input_schema: { type: 'object', properties: { url: { type: 'string' } } },
        destination: 'https://example.com',
        credential_handle: 'cred-1',
      },
      lookup: {
        description: 'Look up a url',
        input_schema: {
          type: 'object',
          properties: { url: { type: 'string' } },
          required: ['url'],
        },
        destination_arg: 'url',
        max_redirects: 2,
      },
      send: { description: 'Send it' },
    },
  };

  async function register(name: string): Promise<string> {
    const tv = await admin.registerTool(
      {
        userId: user,
        kind: 'http',
        name,
        description: 'A tool',
        schemaJson: enc(schema),
        riskClasses: { fetch: 'read', send: 'spend', lookup: 'read' },
        oauthConnectionId: '',
      },
      noPeer,
    );
    return tv.toolId as string;
  }

  it('returns destination_arg per action', async () => {
    const toolId = await register('Dest tool');
    const refs = [{ toolId, version: 1, actions: ['fetch', 'lookup'] }];
    const tools = (await describeTools({ userId: user, refs }, runtime)).tools ?? [];
    expect(tools.find((t) => t.action === 'lookup')?.destinationArg).toBe('url');
    expect(tools.find((t) => t.action === 'fetch')?.destinationArg).toBe('');
  });

  it('maps actions to descriptions and skips unknowns', async () => {
    const toolId = await register('My tool');
    const refs = [
      { toolId, version: 1, actions: ['fetch', 'send', 'nope'] },
      { toolId: newUlid(), version: 1, actions: ['fetch'] },
      { toolId, version: 9, actions: ['fetch'] },
    ];
    const res = await describeTools({ userId: user, refs }, runtime);
    const tools = res.tools ?? [];
    expect(tools).toHaveLength(2);
    const fetch = tools.find((t) => t.action === 'fetch');
    expect(fetch).toMatchObject({
      modelName: 'My_tool__fetch',
      toolId,
      version: 1,
      toolRef: `${toolId}@1:fetch`,
      description: 'Fetch a page',
      destination: 'https://example.com',
      credentialHandle: 'cred-1',
    });
    expect(JSON.parse(fetch?.inputSchemaJson as string)).toEqual(schema.actions.fetch.input_schema);
    expect(new Set(tools.map((t) => t.modelName)).size).toBe(2);
  });

  it('describes legacy list-form actions permissively', async () => {
    const tv = await admin.registerTool(
      {
        userId: user,
        kind: 'http',
        name: 'Lister',
        description: 'List tool',
        schemaJson: enc({ actions: ['fetch'] }),
        riskClasses: { fetch: 'read' },
        oauthConnectionId: '',
      },
      noPeer,
    );
    const refs = [{ toolId: tv.toolId as string, version: 1, actions: ['fetch', 'nope'] }];
    const tools = (await describeTools({ userId: user, refs }, runtime)).tools ?? [];
    expect(tools).toHaveLength(1);
    expect(tools[0]?.description).toBe('List tool');
    expect(JSON.parse(tools[0]?.inputSchemaJson as string)).toEqual({ type: 'object' });
  });

  it('falls back to an object schema when the legacy input_schema is not object-typed', async () => {
    const tv = await admin.registerTool(
      {
        userId: user,
        kind: 'http',
        name: 'ArrayIn',
        description: 'Array schema tool',
        schemaJson: enc({ actions: ['fetch'], input_schema: { type: 'array' } }),
        riskClasses: { fetch: 'read' },
        oauthConnectionId: '',
      },
      noPeer,
    );
    const refs = [{ toolId: tv.toolId as string, version: 1, actions: ['fetch'] }];
    const tools = (await describeTools({ userId: user, refs }, runtime)).tools ?? [];
    expect(tools).toHaveLength(1);
    expect(JSON.parse(tools[0]?.inputSchemaJson as string)).toEqual({ type: 'object' });
  });

  it('keeps model names unique across tools with the same name', async () => {
    const a = await register('Same');
    const b = await register('Same');
    const refs = [a, b].map((toolId) => ({ toolId, version: 1, actions: ['fetch'] }));
    const tools = (await describeTools({ userId: user, refs }, runtime)).tools ?? [];
    expect(tools).toHaveLength(2);
    expect(tools[0]?.modelName).not.toBe(tools[1]?.modelName);
  });

  it("does not expose another user's tools (RLS)", async () => {
    const toolId = await register('Private');
    const refs = [{ toolId, version: 1, actions: ['fetch'] }];
    expect((await describeTools({ userId: other, refs }, runtime)).tools).toEqual([]);
    expect((await describeTools({ userId: user, refs }, runtime)).tools).toHaveLength(1);
  });
});
