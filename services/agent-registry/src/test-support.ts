import { createClient, Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { Client, HandlerContext } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { DescService } from '@bufbuild/protobuf';
import { AGENT_TOOL_ACTIONS_MAX, AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
import { createLogger, peerSpiffeId, spiffeId, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import type pg from 'pg';
import { vi } from 'vitest';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const RADIX = 32;
const SUFFIX_LEN = 10;

export const unique = (): string =>
  '0' +
  Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * RADIX)]).join('');

export const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;

export const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e)).code;

export const ctxFor = (service: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, spiffeId(service)) }) as HandlerContext;

export const later = (fn: () => unknown): Promise<unknown> => Promise.resolve().then(fn);

type Routes = Parameters<typeof startGrpcServer>[0]['routes'];

export async function startTestClient<S extends DescService>(
  service: S,
  routes: Routes,
): Promise<{ server: GrpcServer; client: Client<S> }> {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
  const server = await startGrpcServer({
    service: 'agent-registry-test',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('agent-registry-test', 'silent'),
    routes,
  });
  const client = createClient(
    service,
    createGrpcTransport({ baseUrl: `http://127.0.0.1:${server.port}` }),
  );
  return { server, client };
}

export async function asRegistry<T>(
  pool: pg.Pool,
  userId: string,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    await client.query('SET LOCAL ROLE registry_service');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

export const grantsOf = (total: number) =>
  Array.from({ length: Math.ceil(total / AGENT_TOOLS_MAX_ACTIONS) }, (_, t) => ({
    toolId: `t${t}`,
    version: 1,
    actions: Array.from(
      { length: Math.min(AGENT_TOOLS_MAX_ACTIONS, total - t * AGENT_TOOLS_MAX_ACTIONS) },
      (_, i) => `a${i}`,
    ),
  }));

export const specOfTotal = (total: number) => ({
  name: 'a',
  instructions: 'x',
  tools: grantsOf(total).map(({ toolId, ...g }) => ({ tool_id: toolId, ...g })),
});

export function readOnlyClient(
  ids: { userId: string; agentId: string },
  total: number,
): pg.PoolClient {
  const agent = { id: ids.agentId, owner_id: ids.userId, active_definition_version: 1 };
  const spec = specOfTotal(total);
  const definition = { agent_id: ids.agentId, version: 1, spec, risky: false, created_at: null };
  const query = (sql: string): Promise<unknown> => {
    if (sql.startsWith('SELECT id, owner_id')) return Promise.resolve({ rows: [agent] });
    if (sql.startsWith('SELECT agent_id, version')) return Promise.resolve({ rows: [definition] });
    return Promise.reject(new Error(`unexpected query: ${sql}`));
  };
  return { query } as unknown as pg.PoolClient;
}

export const WRITE_REACHED = /unexpected query: SELECT max\(version\)/;

export const overLimit = (total: number) => ({
  code: Code.InvalidArgument,
  rawMessage: `an agent can hold at most ${AGENT_TOOL_ACTIONS_MAX} tool actions; this change would give it ${total}`,
});
