import { Code, ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { newUlid } from './admin-common.js';
import { createMcpAdmin, groupRiskClasses } from './mcp-admin.js';
import { canonicalJson, createMcpIntrospector, mcpToolId, schemaHash } from './mcp-introspector.js';
import { codeOf, ctx, logger, post, search } from './test-support.js';

describe('schema hash and ids (no DB)', () => {
  it('canonicalises key order and sorts tools by name', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}',
    );
    const reordered = { ...post, inputSchema: { b: 2 } };
    expect(schemaHash([search, post])).toBe(schemaHash([reordered, search]));
    expect(schemaHash([search])).toMatch(/^[0-9a-f]{64}$/);
    expect(schemaHash([search])).not.toBe(schemaHash([{ ...search, description: 'x' }]));
  });

  it('builds tool ids without @, : or whitespace', () => {
    expect(mcpToolId('SRV', 'post:msg @x y')).toBe('mcp_SRV_post_msg__x_y');
  });

  it('groups risk classes by tool; bare tool key means action call', () => {
    const g = groupRiskClasses([search, post], { search: 'read', 'post:msg:send': 'spend' });
    expect(g.get('search')).toEqual({ call: 'read' });
    expect(g.get('post:msg')).toEqual({ send: 'spend' });
    expect(() => groupRiskClasses([search], { nope: 'read' })).toThrow(ConnectError);
  });

  it('introspection without a runner URL is Unavailable', async () => {
    const intro = createMcpIntrospector(undefined);
    const req = { userId: newUlid(), url: 'https://x', authMethod: '', credentialHandle: '' };
    expect(await codeOf(intro(req))).toBe(Code.Unavailable);
  });

  it('rejects bad input before touching the DB', async () => {
    const admin = createMcpAdmin(undefined as unknown as pg.Pool, logger, () =>
      Promise.resolve([]),
    );
    const base = {
      userId: newUlid(),
      url: 'https://x',
      authMethod: 'none',
      credentialHandle: '',
      riskClasses: {},
    };
    expect(await codeOf(admin.registerMcpServer({ ...base, userId: 'bad' }, ctx))).toBe(
      Code.InvalidArgument,
    );
    expect(await codeOf(admin.registerMcpServer({ ...base, url: 'ftp://x' }, ctx))).toBe(
      Code.InvalidArgument,
    );
  });
});
