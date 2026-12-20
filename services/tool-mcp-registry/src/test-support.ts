import { randomBytes } from 'node:crypto';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import { afterAll, beforeAll, vi } from 'vitest';
import type { McpToolInfo } from './mcp-introspector.js';
import type { createDescribeTools } from './tool-catalog.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_TAIL = 25;

beforeAll(() => {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

export const logger = { info: () => undefined };
export const ctx = { values: createContextValues() } as unknown as HandlerContext;
export const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

export function ulid(): string {
  const tail = Array.from(randomBytes(ULID_TAIL), (b) => CROCKFORD[b % CROCKFORD.length]).join('');
  return `0${tail}`;
}

export async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  try {
    await p;
  } catch (e) {
    return ConnectError.from(e).code;
  }
  return undefined;
}

export const search: McpToolInfo = {
  name: 'search',
  description: 'Searches',
  inputSchema: { a: 1 },
};
export const post: McpToolInfo = { name: 'post:msg', description: 'Posts', inputSchema: { b: 2 } };

export type RefInit = { toolId: string; version: number; actions: string[] };
export const loose =
  (fn: ReturnType<typeof createDescribeTools>) =>
  (req: { userId: string; refs: RefInit[] }, c: HandlerContext) =>
    fn(req as unknown as Parameters<typeof fn>[0], c);
export const ctxOf = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as unknown as HandlerContext;

export const runtime = ctxOf(spiffeId('agent-runtime'));

export const classes = { fetch: 'read', send: 'spend' };
export const schemaJson = enc({ actions: ['fetch', 'send'], allowed_domains: ['example.com'] });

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
