/**
 * Test harness for the routines endpoints: the real routes over real Postgres, with the pool
 * running as `platform_api_routines` so row-level security applies. Needs a Postgres reachable
 * at `DATABASE_URL`; it is migrated on start.
 */
import { createPool, migrate } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { createRoutes } from './routes.js';
import { insertAgentPair, stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

/** Which of the two seeded users makes a request. */
export type Caller = 'a' | 'b';

/** A running routines API over real Postgres. */
export interface RoutinesHarness {
  /** `http://127.0.0.1:<port>`. */
  base: string;
  userA: string;
  userB: string;
  /** An active agent owned by user A. */
  agentA: string;
  /** An active agent owned by user B. */
  agentB: string;
  /** Pool for seeding and reading rows as the (privileged) migrator. */
  admin: pg.Pool;
  /** Send a JSON request as `user` (or unauthenticated when null). */
  call(method: string, path: string, user: Caller | null, body?: unknown): Promise<Response>;
  /** Stop the server and close the pools. */
  close(): Promise<void>;
}

/**
 * Start the routines API over real Postgres.
 * @param databaseUrl - Postgres connection string; migrated before use.
 */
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

/** A valid schedule-routine create body (without `agent_id`, which comes from the path). */
export const scheduleBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: 'Morning digest',
  kind: 'schedule',
  cron: '0 9 * * *',
  timezone: 'Europe/Berlin',
  prompt: 'Summarise my inbox',
  ...over,
});
