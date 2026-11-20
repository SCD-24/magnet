import { randomBytes } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { RiskClass } from '@magnet/guard-proto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeOf, logger, ulid } from './test-support.js';
import { createGetToolRisk, createGetToolRisks } from './tool-risk.js';

describe.skipIf(!process.env.DATABASE_URL)('ToolRisk against Postgres (needs DATABASE_URL)', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const handler = createGetToolRisk(pool, logger);
  const owner = ulid();
  const other = ulid();
  const run = randomBytes(4).toString('hex');
  const ownTool = `t-own-${run}`;
  const badTool = `t-bad-${run}`;
  const mcpTool = `t-mcp-${run}`;
  const revokedTool = `t-mcprev-${run}`;
  const noCredTool = `t-mcpnocred-${run}`;
  const codeTool = `t-code-${run}`;
  const promptTool = `t-prompt-${run}`;
  const builtinTool = `t-builtin-${run}`;
  let prefixSeq = 0;
  const noRole = { devRole: '', devArgs: {}, codeWebHost: '', foldRepoCase: false };
  const classes = { fetch: 'read', send: 'spend' };
  const schema = { allowed_domains: ['example.com'] };

  // Seeds a tenant-owned tool version as `owner` (tenant RLS lets a user insert only its own
  // rows). Catalogue (NULL-owner) rows are never written here: the migration-seeded web_search
  // covers global visibility, and no DDL or table lock is taken, so parallel files can't deadlock.
  async function seed(
    id: string,
    version: number,
    redteam: string,
    riskClasses: Record<string, string> = classes,
    toolSchema: unknown = schema,
    status = 'approved',
    kind = 'http',
  ): Promise<void> {
    await withUserContext(pool, owner, async (c) => {
      await c.query(
        'INSERT INTO tools.tool (id, owner_id, kind) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [id, owner, kind],
      );
      await c.query(
        'INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [id, version, owner, toolSchema, riskClasses, 'passed', redteam, status],
      );
    });
  }

  // Seeds an owner mcp_server plus a kind 'mcp' tool (schema.mcp_tool = real upstream name) bound to it.
  async function seedMcp(
    id: string,
    status: string,
    handle: string | null,
    url = 'https://mcp.example.com/rpc',
    versionStatus = 'approved',
  ): Promise<void> {
    const serverId = `srv-${id}`;
    await withUserContext(pool, owner, async (c) => {
      await c.query(
        'INSERT INTO tools.mcp_server (id, owner_id, url, status, prefix, credential_handle) VALUES ($1, $2, $3, $4, $5, $6)',
        [serverId, owner, url, status, `p${run}${(prefixSeq += 1)}`, handle],
      );
      await c.query(
        'INSERT INTO tools.tool (id, owner_id, kind, name, mcp_server_id) VALUES ($1, $2, $3, $4, $5)',
        [id, owner, 'mcp', 'srv_search', serverId],
      );
    });
    await seedMcpVersion(id, 1, versionStatus);
  }

  // Adds a version of a seeded mcp tool.
  async function seedMcpVersion(id: string, version: number, status: string): Promise<void> {
    await withUserContext(pool, owner, async (c) => {
      await c.query(
        'INSERT INTO tools.tool_version (tool_id, version, user_id, schema, risk_classes, lint_status, redteam_status, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [
          id,
          version,
          owner,
          { actions: ['call'], mcp_tool: 'Search-Docs' },
          { call: 'read' },
          'passed',
          'passed',
          status,
        ],
      );
    });
  }

  beforeAll(async () => {
    await seed(ownTool, 1, 'passed');
    await seed(ownTool, 2, 'failed');
    await seed(ownTool, 3, 'passed', classes, schema, 'pending_approval');
    await seedMcp(mcpTool, 'active', 'cred-1');
    await seedMcp(revokedTool, 'revoked', 'cred-2');
    await seedMcp(noCredTool, 'active', null);
    await seed(codeTool, 1, 'passed', classes, schema, 'approved', 'code');
    await seed(promptTool, 1, 'passed', classes, schema, 'approved', 'prompt');
    await seed(builtinTool, 1, 'passed', classes, schema, 'approved', 'builtin');
    await seed(badTool, 1, 'passed', { fetch: 'constructor', send: '__proto__', x: 'nope' });
  });

  it('FailedPrecondition tool_version_not_approved for non-approved status', async () => {
    const err = await handler({ userId: owner, toolRef: `${ownTool}@3:fetch` }).then(
      () => undefined,
      (e: unknown) => ConnectError.from(e),
    );
    expect(err?.code).toBe(Code.FailedPrecondition);
    expect(err?.rawMessage).toBe('tool_version_not_approved');
  });

  it('GetToolRisks returns mixed per-item results in input order', async () => {
    const batch = createGetToolRisks(pool, logger);
    const refs = [
      'web_search@1:search',
      'bad',
      `${ownTool}@9:fetch`,
      `${ownTool}@2:fetch`,
      `${ownTool}@3:fetch`,
      'web_search@9:search',
      `${ownTool}@1:nope`,
    ];
    const res = await batch({ userId: owner, toolRefs: refs });
    const out = (res.results ?? []).map((r) => [
      r.toolRef,
      r.result?.case,
      (r.result?.value as { code?: number }).code,
    ]);
    expect(out).toEqual([
      [refs[0], 'info', undefined],
      ['bad', 'error', Code.InvalidArgument],
      [refs[2], 'error', Code.NotFound],
      [refs[3], 'info', undefined],
      [refs[4], 'error', Code.FailedPrecondition],
      [refs[5], 'error', Code.NotFound],
      [refs[6], 'error', Code.NotFound],
    ]);

    // Another tenant must not see the owner's tool; the global tool stays visible.
    const crossRefs = [`${ownTool}@1:fetch`, 'web_search@1:search'];
    const cross = await batch({ userId: other, toolRefs: crossRefs });
    const crossOut = (cross.results ?? []).map((r) => [
      r.toolRef,
      r.result?.case,
      (r.result?.value as { code?: number }).code,
    ]);
    expect(crossOut).toEqual([
      [crossRefs[0], 'error', Code.NotFound],
      [crossRefs[1], 'info', undefined],
    ]);
  });

  describe('mcp tool pause and floating', () => {
    const floated = `t-mcpfloat-${run}`;
    const paused = `t-mcpall-paused-${run}`;
    beforeAll(async () => {
      await seedMcp(floated, 'active', 'cred-3', undefined, 'paused');
      await seedMcpVersion(floated, 2, 'approved');
      await seedMcp(paused, 'active', 'cred-4', undefined, 'paused');
    });

    it('floats an mcp ref to the latest approved version', async () => {
      for (const v of [1, 2]) {
        const res = await handler({ userId: owner, toolRef: `${floated}@${v}:call` });
        expect(res).toMatchObject({ toolId: floated, version: '2', mcpTool: 'Search-Docs' });
      }
    });

    it('answers tool_paused when only paused versions exist', async () => {
      const err = await handler({ userId: owner, toolRef: `${paused}@1:call` }).then(
        () => undefined,
        (e: unknown) => ConnectError.from(e),
      );
      expect(err?.code).toBe(Code.FailedPrecondition);
      expect(err?.rawMessage).toBe('tool_paused');
    });

    it('reports tool_paused and the floated version per item in a batch', async () => {
      const refs = [`${paused}@1:call`, `${floated}@1:call`, `${paused}@9:call`];
      const res = await createGetToolRisks(pool, logger)({ userId: owner, toolRefs: refs });
      const out = (res.results ?? []).map((r) => [r.result?.case, r.result?.value]);
      expect(out[0]).toEqual(['error', { code: Code.FailedPrecondition, message: 'tool_paused' }]);
      expect(out[1]?.[0]).toBe('info');
      expect((out[1]?.[1] as { version: string }).version).toBe('2');
      expect((out[2]?.[1] as { code: number }).code).toBe(Code.NotFound);
    });
  });

  it('rejects inherited or unknown risk class strings without crashing', async () => {
    for (const action of ['fetch', 'send', 'x']) {
      const p = handler({ userId: owner, toolRef: `${badTool}@1:${action}` });
      expect(await codeOf(p)).toBe(Code.FailedPrecondition);
    }
    expect(await codeOf(handler({ userId: owner, toolRef: `${badTool}@1:constructor` }))).toBe(
      Code.NotFound,
    );
  });

  afterAll(async () => {
    // tool_version rows are immutable (0011 trigger blocks DELETE); ids are unique per run,
    // so seeded rows are left in place rather than deleted.
    await pool.end();
  });

  it('returns the class and domains of a global tool', async () => {
    // web_search@1 is the catalogue row seeded by migration 0056 (NULL owner, read-only here).
    const res = await handler({ userId: other, toolRef: 'web_search@1:search' });
    expect(res).toEqual({
      toolId: 'web_search',
      version: '1',
      action: 'search',
      riskClass: RiskClass.READ,
      allowedDomains: ['api.search.brave.com'],
      destinationArg: '',
      maxRedirects: 0,
      mcpTool: '',
      fixedDestination: '',
      credentialHandle: '',
      ...noRole,
    });
  });

  it('returns the spend class and domains of an owned tool', async () => {
    const res = await handler({ userId: owner, toolRef: `${ownTool}@1:send` });
    expect(res).toEqual({
      toolId: ownTool,
      version: '1',
      action: 'send',
      riskClass: RiskClass.SPEND,
      allowedDomains: ['example.com'],
      destinationArg: '',
      maxRedirects: 0,
      mcpTool: '',
      fixedDestination: '',
      credentialHandle: '',
      ...noRole,
    });
  });

  it('returns destination_arg and max_redirects of the action', async () => {
    const tool = `t-dest-${run}`;
    const destSchema = {
      allowed_domains: ['*'],
      actions: {
        fetch: {
          destination_arg: 'url',
          max_redirects: 2,
          input_schema: {
            type: 'object',
            properties: { url: { type: 'string' } },
            required: ['url'],
          },
        },
        send: {},
      },
    };
    await seed(tool, 1, 'passed', classes, destSchema);
    const fetched = await handler({ userId: owner, toolRef: `${tool}@1:fetch` });
    expect(fetched).toMatchObject({ destinationArg: 'url', maxRedirects: 2 });
    const sent = await handler({ userId: owner, toolRef: `${tool}@1:send` });
    expect(sent).toMatchObject({ destinationArg: '', maxRedirects: 0 });
  });

  it('shows a user-owned tool only to its owner', async () => {
    const ref = `${ownTool}@1:fetch`;
    expect((await handler({ userId: owner, toolRef: ref })).riskClass).toBe(RiskClass.READ);
    expect(await codeOf(handler({ userId: other, toolRef: ref }))).toBe(Code.NotFound);
  });

  it('NotFound for unknown action or version', async () => {
    expect(await codeOf(handler({ userId: owner, toolRef: `${ownTool}@1:nope` }))).toBe(
      Code.NotFound,
    );
    expect(await codeOf(handler({ userId: owner, toolRef: `${ownTool}@9:fetch` }))).toBe(
      Code.NotFound,
    );
  });

  it('serves a tool version regardless of red-team status', async () => {
    const res = await handler({ userId: owner, toolRef: `${ownTool}@2:fetch` });
    expect(res.riskClass).toBe(RiskClass.READ);
  });

  it('serves an active-server mcp tool with destination, credential and upstream name', async () => {
    const res = await handler({ userId: owner, toolRef: `${mcpTool}@1:call` });
    expect(res).toEqual({
      toolId: mcpTool,
      version: '1',
      action: 'call',
      riskClass: RiskClass.READ,
      allowedDomains: ['mcp.example.com'],
      destinationArg: '',
      maxRedirects: 0,
      mcpTool: 'Search-Docs',
      fixedDestination: 'https://mcp.example.com/rpc',
      credentialHandle: 'cred-1',
      ...noRole,
    });
    const bare = await handler({ userId: owner, toolRef: `${noCredTool}@1:call` });
    expect(bare.credentialHandle).toBe('');
  });

  it('allows the bare lowercased hostname of an mcp server with a port and mixed-case host', async () => {
    const tool = `t-mcpport-${run}`;
    const url = 'https://Mcp.Example.com:8443/rpc';
    await seedMcp(tool, 'active', 'cred-3', url);
    const res = await handler({ userId: owner, toolRef: `${tool}@1:call` });
    expect(res.allowedDomains).toEqual(['mcp.example.com']);
    expect(res.fixedDestination).toBe(url);
  });

  it('fails closed for an mcp tool whose server is not active', async () => {
    expect(await codeOf(handler({ userId: owner, toolRef: `${revokedTool}@1:call` }))).toBe(
      Code.NotFound,
    );
    const res = await createGetToolRisks(
      pool,
      logger,
    )({
      userId: owner,
      toolRefs: [`${revokedTool}@1:call`, `${mcpTool}@1:call`],
    });
    expect((res.results ?? []).map((r) => r.result?.case)).toEqual(['error', 'info']);
  });

  async function seedConnection(status: string): Promise<string> {
    const id = ulid();
    await withUserContext(pool, owner, (c) =>
      c.query(
        'INSERT INTO tools.oauth_connection (id, user_id, provider, scopes, vault_ref, status) VALUES ($1, $2, $3, $4, $5, $6)',
        [id, owner, 'github', [], '', status],
      ),
    );
    return id;
  }

  describe('a connection that needs reconnect', () => {
    // Distinct id lengths keep seedMcp's generated prefixes apart.
    const staleMcp = `t-mcpstale-${run}`;
    const freshMcp = `t-mcpok-${run}`;
    const staleHttp = `t-httpstale-${run}`;

    beforeAll(async () => {
      const stale = await seedConnection('needs_reconnect');
      await seedMcp(staleMcp, 'active', `conn.${stale}`);
      await seedMcp(freshMcp, 'active', `conn.${await seedConnection('active')}`);
      await seed(staleHttp, 1, 'passed');
      await withUserContext(pool, owner, (c) =>
        c.query('UPDATE tools.tool SET oauth_connection_id = $2 WHERE id = $1', [staleHttp, stale]),
      );
    });

    it('GetToolRisk fails FailedPrecondition connection_needs_reconnect', async () => {
      const err = await handler({ userId: owner, toolRef: `${staleMcp}@1:call` }).then(
        () => undefined,
        (e: unknown) => ConnectError.from(e),
      );
      expect([err?.code, err?.rawMessage]).toEqual([
        Code.FailedPrecondition,
        'connection_needs_reconnect',
      ]);
    });

    it('GetToolRisks fails only the refs whose connection needs reconnect', async () => {
      const refs = [`${staleMcp}@1:call`, `${freshMcp}@1:call`, `${staleHttp}@1:fetch`];
      const res = await createGetToolRisks(pool, logger)({ userId: owner, toolRefs: refs });
      const out = (res.results ?? []).map((r) => [
        r.result?.case,
        (r.result?.value as { message?: string }).message,
      ]);
      expect(out).toEqual([
        ['error', 'connection_needs_reconnect'],
        ['info', undefined],
        ['error', 'connection_needs_reconnect'],
      ]);
    });
  });

  it('FailedPrecondition tool_kind_unsupported for code tools, serves prompt and builtin', async () => {
    const err = await handler({ userId: owner, toolRef: `${codeTool}@1:fetch` }).then(
      () => undefined,
      (e: unknown) => ConnectError.from(e),
    );
    expect(err?.code).toBe(Code.FailedPrecondition);
    expect(err?.rawMessage).toBe('tool_kind_unsupported');
    const refs = [codeTool, promptTool, builtinTool].map((t) => `${t}@1:fetch`);
    const res = await createGetToolRisks(pool, logger)({ userId: owner, toolRefs: refs });
    expect((res.results ?? []).map((r) => r.result?.case)).toEqual(['error', 'info', 'info']);
    expect((res.results?.[0]?.result?.value as { message?: string }).message).toBe(
      'tool_kind_unsupported',
    );
  });
});
