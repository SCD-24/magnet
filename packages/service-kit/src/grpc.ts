import { createSecureServer, createServer } from 'node:http2';
import type { Http2Server, Http2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import type { ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import type { Logger } from './logger.js';

const DEFAULT_HOST = '0.0.0.0';

/** mTLS material for the gRPC server. */
export interface GrpcTlsOptions {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

/** Options for {@link startGrpcServer}. */
export interface GrpcServerOptions {
  service: string;
  port: number;
  host?: string;
  logger: Logger;
  routes: (router: ConnectRouter) => void;
  tls?: GrpcTlsOptions;
}

/** Handle to a running gRPC server. */
export interface GrpcServer {
  port: number;
  close(): Promise<void>;
}

function createHttp2(options: GrpcServerOptions): Http2Server {
  const handler = connectNodeAdapter({
    routes: options.routes,
    grpc: true,
    grpcWeb: false,
    connect: false,
  });
  const { tls } = options;
  if (tls === undefined) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('gRPC server requires TLS when NODE_ENV is production');
    }
    return createServer(handler);
  }
  return createSecureServer(
    { cert: tls.cert, key: tls.key, ca: tls.ca, requestCert: true, rejectUnauthorized: true },
    handler,
  );
}

/** How long in-flight RPCs may finish after a graceful close before sessions are destroyed. */
const GRACEFUL_CLOSE_MS = 5000;

function drain(sessions: Set<Http2Session>): NodeJS.Timeout {
  sessions.forEach((s) => s.close());
  const timer = setTimeout(() => sessions.forEach((s) => s.destroy()), GRACEFUL_CLOSE_MS);
  timer.unref();
  return timer;
}

/**
 * Build a close function that stops accepting, gracefully closes HTTP/2
 * sessions (GOAWAY; in-flight RPCs finish), force-destroys any still open after
 * GRACEFUL_CLOSE_MS, and logs the stop.
 */
function closerFor(
  server: ReturnType<typeof createHttp2>,
  service: string,
  logger: GrpcServerOptions['logger'],
): () => Promise<void> {
  const sessions = new Set<Http2Session>();
  server.on('session', (s) => {
    sessions.add(s);
    s.once('close', () => sessions.delete(s));
  });
  return () =>
    new Promise((done, fail) => {
      const timer = drain(sessions);
      server.close((err) => {
        clearTimeout(timer);
        if (err) return fail(err);
        logger.info({ service }, 'grpc server stopped');
        return done();
      });
    });
}

/**
 * Start a gRPC server (gRPC protocol only) over HTTP/2.
 * Uses mTLS when `tls` is given; plaintext h2c is allowed only outside production.
 * @param options - service name, port (0 for ephemeral), routes, logger and optional TLS.
 * @returns the bound port and a close function.
 */
export function startGrpcServer(options: GrpcServerOptions): Promise<GrpcServer> {
  const { service, port, host = DEFAULT_HOST, logger } = options;
  const server = createHttp2(options);
  const close = closerFor(server, service, logger);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const bound = (server.address() as AddressInfo).port;
      logger.info(
        { service, port: bound, mtls: options.tls !== undefined },
        'grpc server listening',
      );
      resolve({ port: bound, close });
    });
  });
}
