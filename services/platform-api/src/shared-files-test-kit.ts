import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { createRoutes } from './routes.js';
import type { SharedFilesService } from './shared-files.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

/** User the stub verifier maps `Bearer good-a` to. */
export const USER_A = ulid();

type Reply = { status: number; json: Record<string, unknown>; headers: Record<string, unknown> };

function collect(res: IncomingMessage, resolve: (reply: Reply) => void): void {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    resolve({ status: res.statusCode ?? 0, json, headers: res.headers });
  });
}

/** Send a request with a raw path (fetch would collapse `%2e%2e`). */
export function raw(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { authorization: 'Bearer good-a', ...headers },
      },
      (res) => collect(res, resolve),
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    // A declared length with no body sent: flush headers only; the server must not wait.
    if (headers['content-length'] === undefined || body !== undefined) req.end();
    else req.flushHeaders();
  });
}

/** Start the real routes with the given shared-files service on a free port. */
export function serve(sharedFiles: SharedFilesService | undefined): Promise<HttpServer> {
  return startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: stubVerifier,
      userDirectory: stubDirectory({ a: USER_A }),
      agents: stubAgents(() => ({})),
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
      sharedFiles,
    }),
  });
}
