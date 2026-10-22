import { randomBytes } from 'node:crypto';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import { afterAll, beforeAll, vi } from 'vitest';
import type { McpToolInfo } from './mcp-introspector.js';
import type { createDescribeTools } from './tool-catalog.js';

// Shared by the unit (*.test.ts) and database (*.db.test.ts) suites of this package.

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_TAIL = 25;

// The admin/catalog handlers run here with a no-peer context: opt in to the dev-only mode.
beforeAll(() => {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

export const logger = { info: () => undefined };
export const ctx = { values: createContextValues() } as unknown as HandlerContext;
/** JSON-encodes `v` to UTF-8 bytes. */
export const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

/** Random ULID-shaped id (Crockford base32, leading 0). */
export function ulid(): string {
  const tail = Array.from(randomBytes(ULID_TAIL), (b) => CROCKFORD[b % CROCKFORD.length]).join('');
  return `0${tail}`;
}

/** Awaits `p`; returns the ConnectError code it rejected with, or undefined if it resolved. */
export async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  try {
    await p;
  } catch (e) {
    return ConnectError.from(e).code;
  }
  return undefined;
}

// mcp-admin
export const search: McpToolInfo = {
  name: 'search',
  description: 'Searches',
  inputSchema: { a: 1 },
};
export const post: McpToolInfo = { name: 'post:msg', description: 'Posts', inputSchema: { b: 2 } };

// tool-catalog
export type RefInit = { toolId: string; version: number; actions: string[] };
/** Wrap the handler so tests can pass plain request objects (no `$typeName`). */
export const loose =
  (fn: ReturnType<typeof createDescribeTools>) =>
  (req: { userId: string; refs: RefInit[] }, c: HandlerContext) =>
    fn(req as unknown as Parameters<typeof fn>[0], c);
/** Handler context whose peer is the given SPIFFE id. */
export const ctxOf = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as unknown as HandlerContext;

export const runtime = ctxOf(spiffeId('agent-runtime'));

// tools-admin
export const classes = { fetch: 'read', send: 'spend' };
export const schemaJson = enc({ actions: ['fetch', 'send'], allowed_domains: ['example.com'] });

/** A valid RegisterTool request for `userId`, with `over` merged on top. */
export function registerReq(userId: string, over: Record<string, unknown> = {}) {
  return {
    userId,
    kind: 'http',
    name: 'My tool',
    description: 'Fetches pages',
    schemaJson,
    riskClasses: classes,
    oauthConnectionId: '',
    ...over,
  };
}
