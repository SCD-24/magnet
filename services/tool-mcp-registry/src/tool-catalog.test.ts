import { createHash } from 'node:crypto';
import { Code } from '@connectrpc/connect';
import { AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
import { loadConfig, spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { configSchema } from './config.js';
import { listedConnectorSchema } from './listed-connectors.js';
import { newUlid } from './admin-common.js';
import { codeOf, ctxOf, logger, loose, runtime } from './test-support.js';
import type { RefInit } from './test-support.js';
import { MAX_ACTIONS_PER_REF, MAX_REFS, createDescribeTools, modelName } from './tool-catalog.js';

// The catalog query runs on a stub client that answers `catalogRows`.
const catalogRows: unknown[] = [];
vi.mock('@magnet/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magnet/db')>()),
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => unknown) =>
    fn({ query: () => Promise.resolve({ rows: catalogRows }) }),
}));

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
  });

  const oversized = Array.from({ length: MAX_ACTIONS_PER_REF + 1 }, (_, i) => `a${i}`);
  const oversizedRefs = [
    { toolId: 't', version: 1, actions: oversized },
    { toolId: 'a@b', version: 1, actions: ['x'] },
  ];

  it('skips an oversized ref and warns once with the event and fields', async () => {
    const warn = vi.fn();
    const info = vi.fn();
    const tools = loose(createDescribeTools(undefined as unknown as pg.Pool, { info, warn }));
    expect(await tools({ userId: user, refs: oversizedRefs }, runtime)).toEqual({ tools: [] });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'tool_catalog.ref_oversized',
        toolId: 't',
        version: 1,
        actions: MAX_ACTIONS_PER_REF + 1,
        limit: MAX_ACTIONS_PER_REF,
      },
      expect.any(String),
    );
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ refs: 2, skippedRefs: 2 }),
      'tools described',
    );
  });

  it('skips a malformed and oversized ref without logging its tool id', async () => {
    const warn = vi.fn();
    const info = vi.fn();
    const tools = loose(createDescribeTools(undefined as unknown as pg.Pool, { info, warn }));
    const refs = [{ toolId: 'bad id@x', version: 1, actions: oversized }];
    expect(await tools({ userId: user, refs }, runtime)).toEqual({ tools: [] });
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'tool_catalog.ref_oversized' }),
      expect.any(String),
    );
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ refs: 1, skippedRefs: 1 }),
      'tools described',
    );
  });

  it('logs the oversized ref through info when the logger has no warn', async () => {
    const info = vi.fn();
    const tools = loose(createDescribeTools(undefined as unknown as pg.Pool, { info }));
    await tools({ userId: user, refs: oversizedRefs }, runtime);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'tool_catalog.ref_oversized', toolId: 't' }),
      expect.any(String),
    );
  });

  it('accepts as many actions per ref as an agent grant may list', async () => {
    // The computer tool lists 17.
    expect(MAX_ACTIONS_PER_REF).toBeGreaterThanOrEqual(AGENT_TOOLS_MAX_ACTIONS);
    const actions = Array.from({ length: AGENT_TOOLS_MAX_ACTIONS }, (_, i) => `a${i}`);
    const refs = [{ toolId: 'a@b', version: 1, actions }];
    expect(await describeTools({ userId: user, refs }, runtime)).toEqual({ tools: [] });
  });

  it('returns nothing without querying when all refs are malformed', async () => {
    const refs = [{ toolId: 'a@b', version: 1, actions: ['x'] }];
    expect(await describeTools({ userId: user, refs }, runtime)).toEqual({ tools: [] });
  });
});

describe('DescribeTools dev role (stubbed query)', () => {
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
        { name: 'plain_write', toolset: 'repos', riskClass: 'write-reversible', description: 'W' },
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
  const user = newUlid();
  const row = (kind: string, url: string | null, mcpTool: string) => ({
    ...{ tool_id: 't1', version: 1, req_version: 1, name: 'srv_tool', description: 'd' },
    ...{ schema: { actions: ['call'], mcp_tool: mcpTool }, risk_classes: { call: 'write' } },
    ...{ kind, mcp_url: url, mcp_credential_handle: 'h' },
  });
  const refs = [{ toolId: 't1', version: 1, actions: ['call'] }];
  const dev = { connectors: catalogue };
  const roleOf = async (r: object, ctx: typeof dev | undefined): Promise<string | undefined> => {
    catalogRows.splice(0, catalogRows.length, r);
    const fn = loose(createDescribeTools(undefined as unknown as pg.Pool, logger, ctx));
    return (await fn({ userId: user, refs }, runtime)).tools?.[0]?.devRole;
  };

  it('gives the role only to the catalogue tool on the catalogue endpoint', async () => {
    expect(await roleOf(row('mcp', ENDPOINT, 'open_change'), dev)).toBe('open_pr');
    expect(await roleOf(row('mcp', 'https://mcp.example.net/mcp/', 'open_change'), dev)).toBe('');
    expect(await roleOf(row('mcp', ENDPOINT, 'plain_write'), dev)).toBe('');
    expect(await roleOf(row('http', null, 'open_change'), dev)).toBe('');
  });

  it('ignores NATIVE_DEVELOPMENT=false: only a missing catalogue gives no role', async () => {
    const config = loadConfig(configSchema, { NATIVE_DEVELOPMENT: 'false' });
    expect(config).not.toHaveProperty('NATIVE_DEVELOPMENT');
    expect(await roleOf(row('mcp', ENDPOINT, 'open_change'), dev)).toBe('open_pr');
    expect(await roleOf(row('mcp', ENDPOINT, 'open_change'), undefined)).toBe('');
  });
});
