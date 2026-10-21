import type { Client } from '@connectrpc/connect';
import type { PolicyGuard } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, vi } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

export interface ApprovalsHarness {
  decideApproval: ReturnType<typeof vi.fn>;
  convertApprovalToRule: ReturnType<typeof vi.fn>;
  post: (id: string, body: unknown, raw?: string) => Promise<Response>;
  get: (path: string, user?: string) => Promise<Response>;
  url: () => string;
}

/** Registers the hooks that serve createRoutes with a mocked guard; call at module top level. */
export function useApprovalsServer(
  pool: pg.Pool,
  users: { a: string; b: string },
): ApprovalsHarness {
  const decideApproval = vi.fn();
  const convertApprovalToRule = vi.fn();
  const guard = { decideApproval, convertApprovalToRule } as unknown as Client<typeof PolicyGuard>;
  let server: HttpServer;
  let base: string;

  beforeAll(async () => {
    server = await startHttpServer({
      service: 'platform-api',
      port: 0,
      host: '127.0.0.1',
      logger: createLogger('test', 'silent'),
      handler: createRoutes({
        verifier: stubVerifier,
        userDirectory: stubDirectory({ a: users.a, b: users.b }),
        agents: stubAgents(() => ({})),
        pool,
        webOrigin: 'https://app.example',
        guard,
      }),
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server.close();
  });

  beforeEach(() => {
    decideApproval.mockReset();
    convertApprovalToRule.mockReset();
  });

  return {
    decideApproval,
    convertApprovalToRule,
    url: () => base,
    post: (id, body, raw) =>
      fetch(`${base}/v1/approvals/${id}/decision`, {
        method: 'POST',
        headers: { authorization: 'Bearer good-a', 'content-type': 'application/json' },
        body: raw ?? JSON.stringify(body),
      }),
    get: (path, user = 'a') =>
      fetch(`${base}${path}`, { headers: { authorization: `Bearer good-${user}` } }),
  };
}
