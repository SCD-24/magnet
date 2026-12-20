import { createPool, migrate } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { createRoutes } from './routes.js';
import { insertAgentPair, stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

export type Caller = 'a' | 'b';

export interface RoutinesHarness {
  base: string;
  userA: string;
  userB: string;
  agentA: string;
  agentB: string;
  admin: pg.Pool;
  call(method: string, path: string, user: Caller | null, body?: unknown): Promise<Response>;
  close(): Promise<void>;
}

export async function startRoutinesHarness(databaseUrl: string): Promise<RoutinesHarness> {
  await migrate(databaseUrl);
  const userA = ulid();
  const userB = ulid();
  const admin = createPool(databaseUrl);
  const routines = createPool(databaseUrl);
  routines.on('connect', (c) => void c.query('SET ROLE platform_api_routines'));
  const { senderAgentId: agentA } = await insertAgentPair(admin, userA);
  const { senderAgentId: agentB } = await insertAgentPair(admin, userB);
  const server: HttpServer = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: userA, b: userB }, userA),
      agents: stubAgents(() => ({})),
      pool: routines,
      webOrigin: 'https://app.example',
    }),
  });
  const base = `http://127.0.0.1:${server.port}`;
  return {
    base,
    userA,
    userB,
    agentA,
    agentB,
    admin,
    call: (method, path, user, body) =>
      fetch(`${base}${path}`, {
        method,
        headers: {
          ...(user === null ? {} : { authorization: `Bearer good-${user}` }),
          'content-type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    async close() {
      await server.close();
      await Promise.all([admin.end(), routines.end()]);
    },
  };
}

export const scheduleBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'Morning digest',
  kind: 'schedule',
  cron: '0 9 * * *',
  timezone: 'Europe/Berlin',
  prompt: 'Summarise my inbox',
  ...over,
});
