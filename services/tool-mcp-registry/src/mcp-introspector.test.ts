import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { PolicyGuard } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { collectPages, parseTools, schemaHash } from './mcp-introspector.js';

const REQ = {
  userId: 'u1',
  url: 'https://mcp.example',
  authMethod: 'bearer',
  credentialHandle: 'h1',
};

function page(names: string[], nextCursor: string): { toolsJson: string; nextCursor: string } {
  return { toolsJson: JSON.stringify(names.map((name) => ({ name }))), nextCursor };
}

function fakeClient(pages: { toolsJson: string; nextCursor: string }[]) {
  const introspectMcpServer = vi.fn();
  for (const p of pages) introspectMcpServer.mockResolvedValueOnce(p);
  return {
    introspectMcpServer,
    client: { introspectMcpServer } as unknown as Client<typeof PolicyGuard>,
  };
}

function expectFailedPrecondition(fn: () => unknown): void {
  try {
    fn();
  } catch (e) {
    expect(ConnectError.from(e).code).toBe(Code.FailedPrecondition);
    return;
  }
  throw new Error('expected FailedPrecondition');
}

describe('collectPages', () => {
  it('follows next_cursor verbatim, merges in order and forwards identity on every page', async () => {
    const { client, introspectMcpServer } = fakeClient([
      page(['a'], 'c1'),
      page(['b', 'c'], ' c2=='),
      page(['d'], ''),
    ]);
    const tools = await collectPages(client, REQ);
    expect(tools.map((t) => t.name)).toEqual(['a', 'b', 'c', 'd']);
    const calls = introspectMcpServer.mock.calls.map(([r]) => r);
    expect(calls.map((r) => r.cursor)).toEqual(['', 'c1', ' c2==']);
    for (const r of calls) {
      expect(r).toMatchObject({ userId: 'u1', url: 'https://mcp.example', credentialHandle: 'h1' });
    }
  });

  it('fails FailedPrecondition when the 10-page cap is hit', async () => {
    const { client, introspectMcpServer } = fakeClient(
      Array.from({ length: 10 }, () => page(['x'], 'more')),
    );
    await expect(collectPages(client, REQ)).rejects.toMatchObject({
      code: Code.FailedPrecondition,
    });
    expect(introspectMcpServer).toHaveBeenCalledTimes(10);
  });
});

describe('parseTools', () => {
  it('keeps annotations without validating them and leaves schemaHash unchanged', () => {
    const annotations = { readOnlyHint: true, junk: [1, 'x'] };
    const [withAnn] = parseTools(JSON.stringify([{ name: 'a', annotations }]));
    expect(withAnn?.annotations).toEqual(annotations);
    const [without] = parseTools(JSON.stringify([{ name: 'a' }]));
    expect(without).not.toHaveProperty('annotations');
    expect(schemaHash([withAnn!])).toBe(schemaHash([without!]));
  });

  it('throws FailedPrecondition for a non-array payload or an item without a string name', () => {
    expectFailedPrecondition(() => parseTools('{"name":"a"}'));
    expectFailedPrecondition(() => parseTools(JSON.stringify([{ name: 1 }])));
  });
});
