import { createClient, Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { Client, HandlerContext } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { DescService } from '@bufbuild/protobuf';
import { createLogger, peerSpiffeId, spiffeId, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { vi } from 'vitest';

// Shared by the unit (*.test.ts) and database (*.db.test.ts) suites of this package.

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const RADIX = 32;
const SUFFIX_LEN = 10;

/** Random ULID-shaped id (Crockford base32, leading 0). */
export const unique = (): string =>
  '0' +
  Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * RADIX)]).join('');

/** Random, unique-enough agent handle such as `@t1a2b3c4d5e`. */
export const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;

/** Awaits `p` and returns the ConnectError code it rejected with. */
export const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e)).code;

/** Handler context whose peer is the SPIFFE id of `service`. */
export const ctxFor = (service: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, spiffeId(service)) }) as HandlerContext;

/** Runs `fn` on the next microtask. */
export const later = (fn: () => unknown): Promise<unknown> => Promise.resolve().then(fn);

type Routes = Parameters<typeof startGrpcServer>[0]['routes'];

/** Starts an ephemeral gRPC server with `routes` and a client for `service` bound to it. */
export async function startTestClient<S extends DescService>(
  service: S,
  routes: Routes,
): Promise<{ server: GrpcServer; client: Client<S> }> {
  // Plaintext test server without a peer identity: opt in to the dev-only mode (callers' afterEach/teardown may unstub).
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
