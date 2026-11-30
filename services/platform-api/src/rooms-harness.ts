/**
 * Test harness for the room endpoints: the real routes over real Postgres, with the pool running
 * as a test role that inherits `platform_api_rooms` (rooms), `platform_api_reader` (thread
 * events) and `platform_api_threads` (thread state), the way the deployed service role does, so row-level security applies. Needs a
 * Postgres reachable at `DATABASE_URL`; it is migrated on start.
 */
import { createPool, migrate, withUserContext } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { createRoutes } from './routes.js';
import { insertAgentPair, stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

/** Which of the two seeded users makes a request. */
export type Caller = 'a' | 'b';

/** Service role for the pool: member of the roles the deployed platform-api role holds. */
const TEST_ROLE = 'platform_api_rooms_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_rooms, platform_api_reader;
  END IF;
  -- Thread state (thread list, thread routes); a role created before it existed gets it here.
  IF NOT pg_has_role('${TEST_ROLE}', 'platform_api_threads', 'USAGE') THEN
    GRANT platform_api_threads TO ${TEST_ROLE};
  END IF;
END $$`;

/** A running rooms API over real Postgres. */
export interface RoomsHarness {
  /** `http://127.0.0.1:<port>`. */
  base: string;
  userA: string;
  userB: string;
  /** Two active agents owned by user A. */
  agentA: string;
  agentA2: string;
  /** An active agent owned by user B. */
  agentB: string;
  /** Pool for seeding and reading rows as the (privileged) migrator. */
  admin: pg.Pool;
  /** Create another active agent owned by `user`. */
  newAgent(user: Caller): Promise<string>;
  /** Send a JSON request as `user` (or unauthenticated when null). */
  call(method: string, path: string, user: Caller | null, body?: unknown): Promise<Response>;
  /** Stop the server and close the pools. */
  close(): Promise<void>;
}

/** Options of {@link startRoomsHarness}. */
export interface RoomsHarnessOptions {
  /** Make agentA2 user A's default agent (otherwise A's default names no agent). */
  defaultIsAgentA2?: boolean;
}

/**
 * Start the rooms API over real Postgres.
 * @param databaseUrl - Postgres connection string; migrated before use.
 * @param options - harness options.
 */
export async function startRoomsHarness(
  databaseUrl: string,
  options: RoomsHarnessOptions = {},
): Promise<RoomsHarness> {
  await migrate(databaseUrl);
  const userA = ulid();
  const userB = ulid();
  const admin = createPool(databaseUrl);
  await admin.query(CREATE_ROLE_SQL);
  const api = createPool(databaseUrl);
  api.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
  const pairA = await insertAgentPair(admin, userA);
  const pairB = await insertAgentPair(admin, userB);
  const server: HttpServer = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory(
        { a: userA, b: userB },
        options.defaultIsAgentA2 === true ? pairA.recipientAgentId : userA,
      ),
      agents: stubAgents(() => ({})),
      pool: api,
      webOrigin: 'https://app.example',
    }),
  });
  const base = `http://127.0.0.1:${server.port}`;
  const owners = { a: userA, b: userB };
  return {
    base,
    userA,
    userB,
    agentA: pairA.senderAgentId,
    agentA2: pairA.recipientAgentId,
    agentB: pairB.senderAgentId,
    admin,
    async newAgent(user) {
      const id = ulid();
      const sql = "INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')";
      await withUserContext(admin, owners[user], (c) => c.query(sql, [id, owners[user]]));
      return id;
    },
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
      await Promise.all([admin.end(), api.end()]);
    },
  };
}
