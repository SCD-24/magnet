import { readFileSync } from 'node:fs';
import { createSecureServer, createServer } from 'node:http2';
import type { Http2Server, Http2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { Code, ConnectError, createContextKey, createContextValues } from '@connectrpc/connect';
import type { ConnectRouter, ContextValues, HandlerContext } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { assertInsecureDevAuthAllowed, insecureDevAuthEnabled } from './insecure-dev-auth.js';
import type { Logger } from './logger.js';

const DEFAULT_HOST = '0.0.0.0';

export interface GrpcTlsOptions {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

export interface GrpcServerOptions {
  service: string;
  port: number;
  host?: string;
  logger: Logger;
  routes: (router: ConnectRouter) => void;
  tls?: GrpcTlsOptions;
}

export interface GrpcServer {
  port: number;
  close(): Promise<void>;
}

const TRUST_DOMAIN = 'magnet.local';
const SPIFFE_PREFIX = 'spiffe://';
const URI_SAN_PREFIX = 'URI:';

export const peerSpiffeId = createContextKey<string | undefined>(undefined);

export function spiffeId(service: string): string {
  return `${SPIFFE_PREFIX}${TRUST_DOMAIN}/${service}`;
}

const SAN_ENTRY = /(?:[^,"]|"(?:[^"\\]|\\.)*")+/g;

function sanValue(raw: string): string | undefined {
  if (!raw.startsWith('"')) return raw;
  try {
    return JSON.parse(raw) as string;
  } catch {
    return undefined;
  }
}

export function firstSpiffeUri(san: string | undefined): string | undefined {
  return (san?.match(SAN_ENTRY) ?? [])
    .map((s) => s.trim())
    .filter((s) => s.startsWith(URI_SAN_PREFIX))
    .map((s) => sanValue(s.slice(URI_SAN_PREFIX.length)))
    .find((u) => u?.startsWith(SPIFFE_PREFIX));
}

export function socketSpiffeId(socket: unknown): string | undefined {
  const cert = (socket as TLSSocket).getPeerCertificate?.();
  return firstSpiffeUri(cert?.subjectaltname);
}

function peerContext(req: { socket: unknown }): ContextValues {
  return createContextValues().set(peerSpiffeId, socketSpiffeId(req.socket));
}

export function requireCaller(ctx: HandlerContext, allowed: readonly string[]): void {
  const peer = ctx.values.get(peerSpiffeId);
  if (peer === undefined ? insecureDevAuthEnabled() : allowed.includes(peer)) return;
  throw new ConnectError('caller_not_allowed', Code.PermissionDenied);
}

export function readGrpcTls(config: {
  GRPC_TLS_CERT?: string;
  GRPC_TLS_KEY?: string;
  GRPC_TLS_CA?: string;
}): GrpcTlsOptions | undefined {
  const { GRPC_TLS_CERT: cert, GRPC_TLS_KEY: key, GRPC_TLS_CA: ca } = config;
  if (cert === undefined || key === undefined || ca === undefined) return undefined;
  return { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) };
}

export function invalidArgument(message: string): ConnectError {
  return new ConnectError(message, Code.InvalidArgument);
}

function createHttp2(options: GrpcServerOptions): Http2Server {
  const handler = connectNodeAdapter({
    routes: options.routes,
    grpc: true,
    grpcWeb: false,
    connect: false,
    contextValues: peerContext,
  });
  const { tls } = options;
  if (tls === undefined) {
    if (!insecureDevAuthEnabled()) {
      throw new Error('gRPC server requires TLS unless MAGNET_INSECURE_DEV_AUTH=1 is set');
    }
    return createServer(handler);
  }
  return createSecureServer(
    { cert: tls.cert, key: tls.key, ca: tls.ca, requestCert: true, rejectUnauthorized: true },
    handler,
  );
}

const GRACEFUL_CLOSE_MS = 5000;

function drain(sessions: Set<Http2Session>): NodeJS.Timeout {
  sessions.forEach((s) => s.close());
  const timer = setTimeout(() => sessions.forEach((s) => s.destroy()), GRACEFUL_CLOSE_MS);
  timer.unref();
  return timer;
}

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

export function startGrpcServer(options: GrpcServerOptions): Promise<GrpcServer> {
  const { service, port, host = DEFAULT_HOST, logger } = options;
  assertInsecureDevAuthAllowed(logger);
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
