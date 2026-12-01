import { readFileSync } from 'node:fs';
import { Code, ConnectError } from '@connectrpc/connect';
import { loadConfig } from '@magnet/service-kit';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { configSchema } from './config.js';
import { listedConnectorSchema } from './listed-connectors.js';
import type { ListedConnector } from './listed-connectors.js';
import { codeOf, logger, ulid } from './test-support.js';
import {
  createGetToolRisk,
  createGetToolRisks,
  parseToolRef,
  registerToolRisk,
} from './tool-risk.js';

describe('parseToolRef (no DB)', () => {
  it.each(['', 'a', 'a@1', 'a@1:', 'a@x:read', 'a@0:read', ':read', 'a@1:r:w', 'a b@1:read'])(
    'rejects %j',
    (ref) => {
      expect(() => parseToolRef(ref)).toThrow(ConnectError);
    },
  );

  it('parses tool ids with / . - and int4 versions only', () => {
    expect(parseToolRef('mcp/github@1000000000:read')).toEqual({
      toolId: 'mcp/github',
      version: '1000000000',
      action: 'read',
    });
    expect(() => parseToolRef('x@2147483648:read')).toThrow(ConnectError);
    expect(parseToolRef('x@2147483647:read').version).toBe('2147483647');
  });

  // The cases policy-guard's `parse_tool_ref` reads too (#804): `registry` is what this parser must
  // return, or null when it must refuse the ref.
  const vectors = JSON.parse(
    readFileSync(
      new URL('../../../packages/api-contract/src/tool-ref.vectors.json', import.meta.url),
      'utf8',
    ),
  ) as { name: string; ref: string; registry: [string, string, string] | null }[];

  it.each(vectors)('shared case: $name', ({ ref, registry }) => {
    if (registry === null) {
      expect(() => parseToolRef(ref)).toThrow(ConnectError);
    } else {
      const [toolId, version, action] = registry;
      expect(parseToolRef(ref)).toEqual({ toolId, version, action });
    }
  });

  it('maps malformed refs and bad user ids to InvalidArgument without touching the DB', async () => {
    const handler = createGetToolRisk(undefined as unknown as pg.Pool, logger);
    expect(await codeOf(handler({ userId: ulid(), toolRef: 'bad' }))).toBe(Code.InvalidArgument);
    expect(await codeOf(handler({ userId: 'nope', toolRef: 'a@1:read' }))).toBe(
      Code.InvalidArgument,
    );
  });
});

describe('createGetToolRisks (no DB)', () => {
  it('rejects >64 refs and bad user ids; answers all-invalid batches without a query', async () => {
    const batch = createGetToolRisks(undefined as unknown as pg.Pool, logger);
    const many = Array.from({ length: 65 }, () => 'a@1:read');
    expect(await codeOf(batch({ userId: ulid(), toolRefs: many }))).toBe(Code.InvalidArgument);
    expect(await codeOf(batch({ userId: 'x', toolRefs: [] }))).toBe(Code.InvalidArgument);
    expect(await codeOf(batch({ userId: ulid(), toolRefs: [] }))).toBe(Code.InvalidArgument);
    const res = await batch({ userId: ulid(), toolRefs: ['bad'] });
    expect(res.results?.[0]?.result?.case).toBe('error');
  });
});

describe('registerToolRisk (no DB)', () => {
  const listCodeHosts = (dev?: { connectors: ListedConnector[] }): unknown => {
    let impl: { listCodeHosts: () => unknown } | undefined;
    const router = {
      service: (_s: unknown, i: { listCodeHosts: () => unknown }) => {
        impl = i;
      },
    };
    registerToolRisk(
      router as unknown as Parameters<typeof registerToolRisk>[0],
      undefined as unknown as pg.Pool,
      logger,
      dev,
    );
    return impl?.listCodeHosts();
  };

  it('answers an empty ListCodeHosts without a catalogue', () => {
    expect(listCodeHosts()).toEqual({ hosts: [] });
  });

  it('ignores NATIVE_DEVELOPMENT=false: ListCodeHosts lists the catalogue code hosts', () => {
    const config = loadConfig(configSchema, { NATIVE_DEVELOPMENT: 'false' });
    expect(config).not.toHaveProperty('NATIVE_DEVELOPMENT');
    const connector = listedConnectorSchema.parse({
      ...{ id: 'example', name: 'Example', toolPrefix: 'example' },
      endpoint: 'https://mcp.example.org/mcp/',
      auth: {
        type: 'oauth2',
        authorizationUrl: 'https://git.example.org/login/authorize',
        tokenUrl: 'https://git.example.org/login/token',
        refresh: true,
        readScopes: ['read'],
        writeScopes: ['write'],
      },
      codeHost: { webHost: 'git.example.org', gitHosts: ['git.example.org'], apiHosts: [] },
      tools: [{ name: 'list_refs', toolset: 'repos', riskClass: 'read', description: 'R' }],
    });
    expect(listCodeHosts({ connectors: [connector] })).toEqual({
      hosts: [
        {
          webHost: 'git.example.org',
          gitHosts: ['git.example.org'],
          apiHosts: [],
          foldCase: false,
        },
      ],
    });
  });
});
