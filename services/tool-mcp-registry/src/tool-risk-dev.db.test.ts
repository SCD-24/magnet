import { randomBytes } from 'node:crypto';
import { withUserContext } from '@magnet/db';
import { loadConfig } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { configSchema } from './config.js';
import { listedConnectorSchema } from './listed-connectors.js';
import { logger, ulid } from './test-support.js';
import { createGetToolRisk, createGetToolRisks, registerToolRisk } from './tool-risk.js';

// Same key as MIGRATION_LOCK_KEY (packages/db/src/migrate.ts): each transaction here takes the
// migration lock before it touches a table, as packages/db/src/__fixtures__/db.ts lockMigrationDdl.
const MIGRATION_LOCK_KEY = 7_421_001;
const ENDPOINT = 'https://mcp.example.org/mcp/';

const connector = listedConnectorSchema.parse({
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
    foldCase: true,
  },
  tools: [
    { name: 'list_refs', toolset: 'repos', riskClass: 'read', description: 'Lists refs.' },
    {
      name: 'plain_write',
      toolset: 'repos',
      riskClass: 'write-reversible',
      description: 'Writes.',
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
});
const dev = { connectors: [connector] };

describe.skipIf(!process.env.DATABASE_URL)('ToolRisk dev roles against Postgres', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const owner = ulid();
  const run = randomBytes(4).toString('hex');
  const serverIds: string[] = [];
  const toolIds: string[] = [];

  async function locked<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    return withUserContext(pool, owner, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      return fn(c);
    });
  }

  // Commits an active mcp server at `url` with one approved tool for the remote tool `mcpTool`.
  async function seed(url: string, listedId: string | null, mcpTool: string): Promise<string> {
    const n = serverIds.length;
    const serverId = `srv-dev-${run}-${n}`;
    const toolId = `t-dev-${run}-${n}`;
    await locked(async (c) => {
      await c.query(
        'INSERT INTO tools.mcp_server (id, owner_id, url, status, prefix, credential_handle, listed_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [serverId, owner, url, 'active', `d${run}${n}`, 'cred-dev', listedId],
      );
      await c.query(
        'INSERT INTO tools.tool (id, owner_id, kind, name, mcp_server_id) VALUES ($1, $2, $3, $4, $5)',
        [toolId, owner, 'mcp', 'dev_tool', serverId],
      );
      await c.query(
        'INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status, status) VALUES ($1, 1, $2, $3, $4, $5, $6, $7)',
        [
          toolId,
          owner,
          { actions: ['call'], mcp_tool: mcpTool },
          { call: 'write-reversible' },
          'passed',
          'passed',
          'approved',
        ],
      );
    });
    serverIds.push(serverId);
    toolIds.push(toolId);
    return `${toolId}@1:call`;
  }

  // tools.tool_version rows cannot be deleted (migration 0011), so the seeded servers are revoked.
  afterAll(async () => {
    await locked((c) =>
      c.query("UPDATE tools.mcp_server SET status = 'revoked' WHERE id = ANY($1)", [serverIds]),
    );
    await pool.end();
  });

  it('gives a listed tool with a role its fields, probes and fold flag', async () => {
    const toolRef = await seed(ENDPOINT, 'example', 'open_change');
    const info = await createGetToolRisk(pool, logger, dev)({ userId: owner, toolRef });
    expect(info).toMatchObject({
      devRole: 'open_pr',
      devArgs: { owner: 'org', repo: 'project', head: 'from', base: 'into' },
      codeWebHost: 'git.example.org',
      foldRepoCase: true,
      headProbe: { mcpTool: 'list_refs', shaPointer: '/0/sha', refPointer: '' },
      baseProbe: { mcpTool: 'list_refs', shaPointer: '/0/sha', baseRefPointer: '' },
    });
    expect(JSON.parse(info.headProbe?.argsJson ?? '')).toEqual({
      org: '$owner',
      project: '$repo',
      ref: '$head',
      limit: 1,
    });
    expect(JSON.parse(info.baseProbe?.argsJson ?? '')).toMatchObject({ ref: '$base' });
  });

  it('gives a hand-registered server on the endpoint the same fields', async () => {
    const toolRef = await seed(ENDPOINT, null, 'open_change');
    const info = await createGetToolRisk(pool, logger, dev)({ userId: owner, toolRef });
    expect(info).toMatchObject({ devRole: 'open_pr', codeWebHost: 'git.example.org' });
  });

  it('gives no role to the same tool name on another URL, a changed listed URL or a role-less tool', async () => {
    const refs = [
      await seed('https://mcp.example.net/mcp/', null, 'open_change'),
      await seed('https://mcp.example.net/mcp/', 'example', 'open_change'),
      await seed(ENDPOINT, 'example', 'plain_write'),
      await seed(ENDPOINT, 'example', 'unlisted_tool'),
    ];
    const res = await createGetToolRisks(pool, logger, dev)({ userId: owner, toolRefs: refs });
    for (const r of res.results ?? []) {
      expect(r.result?.case).toBe('info');
      expect(r.result?.value).toMatchObject({ devRole: '', codeWebHost: '', foldRepoCase: false });
      expect(r.result?.value).toMatchObject({ devArgs: {}, headProbe: undefined });
    }
  });

  it('fills the batch answer too', async () => {
    const toolRef = await seed(ENDPOINT, 'example', 'open_change');
    const res = await createGetToolRisks(pool, logger, dev)({ userId: owner, toolRefs: [toolRef] });
    expect(res.results?.[0]?.result?.value).toMatchObject({
      devRole: 'open_pr',
      baseProbe: { mcpTool: 'list_refs' },
    });
  });

  it('ignores NATIVE_DEVELOPMENT=false: the role and ListCodeHosts are still answered', async () => {
    const config = loadConfig(configSchema, { NATIVE_DEVELOPMENT: 'false' });
    expect(config).not.toHaveProperty('NATIVE_DEVELOPMENT');
    const toolRef = await seed(ENDPOINT, 'example', 'open_change');
    const info = await createGetToolRisk(pool, logger, dev)({ userId: owner, toolRef });
    expect(info).toMatchObject({ devRole: 'open_pr', codeWebHost: 'git.example.org' });
    expect(info.headProbe).toMatchObject({ mcpTool: 'list_refs' });
    expect(await listCodeHosts(dev)).toMatchObject({ hosts: [{ webHost: 'git.example.org' }] });
  });

  it('lists the code hosts of the catalogue', async () => {
    expect(await listCodeHosts(dev)).toEqual({
      hosts: [
        {
          webHost: 'git.example.org',
          gitHosts: ['git.example.org'],
          apiHosts: ['api.git.example.org'],
          foldCase: true,
        },
      ],
    });
  });

  // Runs the handler registered for ListCodeHosts through registerToolRisk.
  async function listCodeHosts(ctx: typeof dev): Promise<unknown> {
    let impl: { listCodeHosts: () => unknown } | undefined;
    const router = {
      service: (_s: unknown, i: { listCodeHosts: () => unknown }) => {
        impl = i;
      },
    };
    registerToolRisk(
      router as unknown as Parameters<typeof registerToolRisk>[0],
      pool,
      logger,
      ctx,
    );
    return impl?.listCodeHosts();
  }
});
