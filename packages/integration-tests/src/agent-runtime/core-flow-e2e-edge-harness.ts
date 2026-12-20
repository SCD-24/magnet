import type { IncomingMessage, ServerResponse } from 'node:http';
import { createPool } from '@magnet/db';
import { createLogger, startGrpcServer, startHttpServer } from '@magnet/service-kit';
import type { BearerVerifier, GrpcServer, HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { vi } from 'vitest';
import { createMessagesHandler } from '../../../../services/event-ingestion/src/messages.js';
import { registerContext } from '../../../../services/memory-engine/src/context.js';
import { e2eVerifier } from '../platform-api/model-e2e-harness.js';
import type { E2E } from '../platform-api/model-e2e-harness.js';
import { createRoutes } from '../../../../services/platform-api/src/routes.js';
import { createStream } from '../../../../services/platform-api/src/stream.js';

export type Closer = () => Promise<void>;

export interface EdgeDatabaseUrls {
  platformApi: string;
  eventIngestion: string;
  memoryEngine: string;
}

export interface Edge {
  http: HttpServer;
  memory: GrpcServer;
  baseUrl: string;
}

function dispatch(
  messages: ReturnType<typeof createMessagesHandler>,
  routes: ReturnType<typeof createRoutes>,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const handler = (req.url ?? '').startsWith('/v1/messages') ? messages : routes;
    void handler(req, res);
  };
}

export async function startEdge(
  e2e: E2E,
  urls: EdgeDatabaseUrls,
  closers: Closer[],
): Promise<Edge> {
  const logger = createLogger('core-flow-e2e', 'silent');
  const poolFor = (url: string): pg.Pool => {
    const pool = createPool(url);
    closers.push(() => pool.end());
    return pool;
  };
  const [api, ingestion, memoryPool] = [
    poolFor(urls.platformApi),
    poolFor(urls.eventIngestion),
    poolFor(urls.memoryEngine),
  ];
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
  closers.push(async () => {
    vi.unstubAllEnvs();
  });
  const memory = await startGrpcServer({
    service: 'memory-engine-e2e',
    port: 0,
    host: '127.0.0.1',
    logger,
    routes: (router) => registerContext(router, memoryPool),
  });
  closers.push(() => memory.close());
  const stream = createStream({
    verifier: e2eVerifier,
    userDirectory: e2e.registry.users,
    pool: api,
    logger,
    databaseUrl: urls.platformApi,
  });
  closers.push(() => stream.close());
  const routes = createRoutes({
    verifier: e2eVerifier,
    userDirectory: e2e.registry.users,
    agents: e2e.registry.agents,
    agentAdmin: e2e.registry.admin,
    models: e2e.gateway.models,
    providerConnections: e2e.gateway.connections,
    pool: api,
    webOrigin: 'https://app.example',
  });
  const messages = createMessagesHandler({
    verifier: e2eVerifier as unknown as BearerVerifier,
    users: e2e.registry.users,
    pool: ingestion,
    webOrigin: 'https://app.example',
    logger,
  });
  const http = await startHttpServer({
    service: 'core-flow-e2e',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler: dispatch(messages, routes),
    onUpgrade: stream.onUpgrade,
  });
  closers.push(() => http.close());
  return { http, memory, baseUrl: `http://127.0.0.1:${String(http.port)}` };
}
