import { createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { MemoryContext } from '@magnet/guard-proto';
import { createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import pg from 'pg';
import { vi } from 'vitest';
import { registerContext } from './context.js';
import type { ContextDeps } from './context.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
export const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');

export interface ContextHarness {
  pool: pg.Pool;
  client: Client<typeof MemoryContext>;
  close: () => Promise<void>;
}

/**
 * Starts a MemoryContext gRPC server over a pool from DATABASE_URL and a client for it.
 * @param deps - the retrieval deps; absent (the default) means the flag is off.
 */
export async function startContextHarness(deps?: ContextDeps): Promise<ContextHarness> {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
  const server: GrpcServer = await startGrpcServer({
    service: 'memory-engine-test',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('memory-engine-test', 'silent'),
    routes: (r) => registerContext(r, pool, deps),
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const client = createClient(MemoryContext, createGrpcTransport({ baseUrl }));
  return {
    pool,
    client,
    close: async () => {
      await server.close();
      await pool.end();
      vi.unstubAllEnvs();
    },
  };
}
