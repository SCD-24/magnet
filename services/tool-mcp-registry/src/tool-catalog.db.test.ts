import { randomBytes } from 'node:crypto';
import { createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { listedConnectorSchema } from './listed-connectors.js';
import { enc, logger, loose, runtime } from './test-support.js';
import { MAX_ACTIONS_PER_REF, createDescribeTools } from './tool-catalog.js';
import { createToolsAdmin } from './tools-admin.js';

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

  it('returns the risk class per action', async () => {
    const toolId = await register('Risk tool');
    const refs = [{ toolId, version: 1, actions: ['fetch', 'send'] }];
    const tools = (await describeTools({ userId: user, refs }, runtime)).tools ?? [];
    expect(tools.find((t) => t.action === 'fetch')?.risk).toBe('read');
    expect(tools.find((t) => t.action === 'send')?.risk).toBe('spend');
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

  // Seeds an mcp server plus its kind 'mcp' tool (name = prefixed model name) and version 1.
  async function seedMcp(status: string, versionStatus = 'approved'): Promise<string> {
    const toolId = newUlid();
    const serverId = newUlid();
    await withUserContext(pool, user, async (c) => {
      await c.query(
        'INSERT INTO tools.mcp_server (id, owner_id, url, status, prefix, credential_handle) VALUES ($1, $2, $3, $4, $5, $6)',
        [
          serverId,
          user,
          'https://mcp.example.com/rpc',
          status,
          `p${serverId.slice(-10).toLowerCase()}`,
          'cred-9',
        ],
      );
      await c.query(
        'INSERT INTO tools.tool (id, owner_id, kind, name, mcp_server_id) VALUES ($1, $2, $3, $4, $5)',
        [toolId, user, 'mcp', 'srv_search_docs', serverId],
      );
      await c.query(
        'INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, description, lint_status, redteam_status, status) VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8)',
        [
          toolId,
          user,
          { actions: ['call'], input_schema: { type: 'object' }, mcp_tool: 'Search-Docs' },
          { call: 'read' },
          'Search docs',
          'passed',
          'passed',
          versionStatus,
        ],
      );
    });
    return toolId;
  }

  async function addMcpVersion(toolId: string, version: number, status: string): Promise<void> {
    await withUserContext(pool, user, async (c) => {
      await c.query(
        'INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, description, lint_status, redteam_status, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
        [
          toolId,
          version,
          user,
          { actions: ['call'], input_schema: { type: 'object' }, mcp_tool: 'Search-Docs' },
          { call: 'read' },
          `Search docs v${version}`,
          'passed',
          'passed',
          status,
        ],
      );
    });
  }

  it('describes an mcp tool with the prefixed name, server destination and credential', async () => {
    const toolId = await seedMcp('active');
    const refs = [{ toolId, version: 1, actions: ['call'] }];
    const tools = (await describeTools({ userId: user, refs }, runtime)).tools ?? [];
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      modelName: 'srv_search_docs',
      destination: 'https://mcp.example.com/rpc',
      credentialHandle: 'cred-9',
      description: 'Search docs',
    });
  });

  it('hides an mcp tool whose server is not active', async () => {
    const toolId = await seedMcp('revoked');
    const refs = [{ toolId, version: 1, actions: ['call'] }];
    expect((await describeTools({ userId: user, refs }, runtime)).tools).toEqual([]);
  });

  it('floats an mcp ref to the latest approved version', async () => {
    const toolId = await seedMcp('active', 'paused');
    await addMcpVersion(toolId, 2, 'approved');
    const refs = [{ toolId, version: 1, actions: ['call'] }];
    const tools = (await describeTools({ userId: user, refs }, runtime)).tools ?? [];
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      version: 2,
      toolRef: `${toolId}@2:call`,
      description: 'Search docs v2',
    });
  });

  it('hides an mcp tool whose versions are all paused', async () => {
    const toolId = await seedMcp('active', 'paused');
    const refs = [{ toolId, version: 1, actions: ['call'] }];
    expect((await describeTools({ userId: user, refs }, runtime)).tools).toEqual([]);
  });

  describe('first-party computer tool', () => {
    const grant = DEFAULT_AGENT_TOOLS.find((t) => t.tool_id === 'computer');
    const computer = { toolId: 'computer', version: 1, actions: [...(grant?.actions ?? [])] };
    const oversized = {
      toolId: 'files',
      version: 1,
      actions: Array.from({ length: MAX_ACTIONS_PER_REF + 1 }, (_, i) => `a${i}`),
    };

    it('describes every action of the default computer grant', async () => {
      expect(computer.actions.length).toBeGreaterThan(0);
      const res = await describeTools({ userId: user, refs: [computer] }, runtime);
      expect((res.tools ?? []).map((t) => t.action).sort()).toEqual([...computer.actions].sort());
    });

    it('still describes the computer tool beside an oversized ref of another tool', async () => {
      const res = await describeTools({ userId: user, refs: [oversized, computer] }, runtime);
      expect(res.tools).toHaveLength(computer.actions.length);
    });
  });

  describe('dev role', () => {
    // Same key as MIGRATION_LOCK_KEY (packages/db/src/migrate.ts): the transaction takes the
    // migration lock before it touches a table, as packages/db/src/__fixtures__/db.ts lockMigrationDdl.
    const MIGRATION_LOCK_KEY = 7_421_001;
    const ENDPOINT = 'https://mcp.example.org/mcp/';
    const catalogue = [
      listedConnectorSchema.parse({
        id: 'example',
        name: 'Example',
        toolPrefix: 'example',
        endpoint: ENDPOINT,
        auth: {
          type: 'oauth2',
          authorizationUrl: 'https://git.example.org/login/authorize',
          tokenUrl: 'https://git.example.org/login/token',
          refresh: true,
          readScopes: ['read'],
          writeScopes: ['write'],
        },
        codeHost: {
          webHost: 'git.example.org',
          gitHosts: ['git.example.org'],
          apiHosts: ['api.git.example.org'],
        },
        tools: [
          { name: 'list_refs', toolset: 'repos', riskClass: 'read', description: 'R' },
          {
            name: 'plain_write',
            toolset: 'repos',
            riskClass: 'write-reversible',
            description: 'W',
          },
          {
            name: 'open_change',
            toolset: 'changes',
            riskClass: 'write-reversible',
            description: 'Opens a change.',
            devRole: 'open_pr',
            devArgs: { owner: 'org', repo: 'project', head: 'from', base: 'into' },
            headProbe: {
              tool: 'list_refs',
              args: { org: '$owner', project: '$repo', ref: '$head', limit: 1 },
              shaPointer: '/0/sha',
            },
            baseProbe: {
              tool: 'list_refs',
              args: { org: '$owner', project: '$repo', ref: '$base', limit: 1 },
              shaPointer: '/0/sha',
            },
          },
        ],
      }),
    ];
    const on = loose(createDescribeTools(pool, logger, { connectors: catalogue, enabled: true }));
    const off = loose(createDescribeTools(pool, logger, { connectors: catalogue, enabled: false }));
    const run = randomBytes(4).toString('hex');
    const serverIds: string[] = [];

    // Commits an active mcp server at `url` with one approved tool for the remote tool `mcpTool`.
    async function seedDev(url: string, listedId: string | null, mcpTool: string): Promise<string> {
      const n = serverIds.length;
      const serverId = `srv-cat-${run}-${n}`;
      const toolId = `t-cat-${run}-${n}`;
      await withUserContext(pool, user, async (c) => {
        await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
        await c.query(
          'INSERT INTO tools.mcp_server (id, owner_id, url, status, prefix, credential_handle, listed_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [serverId, user, url, 'active', `c${run}${n}`, 'cred-dev', listedId],
        );
        await c.query(
          'INSERT INTO tools.tool (id, owner_id, kind, name, mcp_server_id) VALUES ($1, $2, $3, $4, $5)',
          [toolId, user, 'mcp', 'dev_tool', serverId],
        );
        await c.query(
          'INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status, status) VALUES ($1, 1, $2, $3, $4, $5, $6, $7)',
          [
            toolId,
            user,
            { actions: ['call'], input_schema: { type: 'object' }, mcp_tool: mcpTool },
            { call: 'write-reversible' },
            'passed',
            'passed',
            'approved',
          ],
        );
      });
      serverIds.push(serverId);
      return toolId;
    }

    // tools.tool_version rows cannot be deleted (migration 0011), so the seeded servers are revoked.
    afterAll(async () => {
      await withUserContext(pool, user, async (c) => {
        await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
        await c.query("UPDATE tools.mcp_server SET status = 'revoked' WHERE id = ANY($1)", [
          serverIds,
        ]);
      });
    });

    const roleOf = async (fn: typeof on, toolId: string): Promise<string | undefined> => {
      const refs = [{ toolId, version: 1, actions: ['call'] }];
      return (await fn({ userId: user, refs }, runtime)).tools?.[0]?.devRole;
    };

    it('answers the role for a listed tool and a hand-registered server on the endpoint', async () => {
      expect(await roleOf(on, await seedDev(ENDPOINT, 'example', 'open_change'))).toBe('open_pr');
      expect(await roleOf(on, await seedDev(ENDPOINT, null, 'open_change'))).toBe('open_pr');
    });

    it('answers no role for another URL, a role-less tool or an unlisted tool', async () => {
      const other = 'https://mcp.example.net/mcp/';
      expect(await roleOf(on, await seedDev(other, null, 'open_change'))).toBe('');
      expect(await roleOf(on, await seedDev(ENDPOINT, 'example', 'plain_write'))).toBe('');
      expect(await roleOf(on, await seedDev(ENDPOINT, 'example', 'unlisted_tool'))).toBe('');
    });

    it('answers no role while the flag is off or without a catalogue', async () => {
      const toolId = await seedDev(ENDPOINT, 'example', 'open_change');
      expect(await roleOf(off, toolId)).toBe('');
      expect(await roleOf(loose(createDescribeTools(pool, logger)), toolId)).toBe('');
    });
  });
});
