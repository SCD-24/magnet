import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';
import { spiffeId } from './grpc.js';
import { requireHttpCaller, sendJson, startHttpServer } from './http.js';
import type { HttpServer } from './http.js';

const fixtureCache = new Map<string, Buffer>();
const fx = (name: string): Buffer => {
  const hit = fixtureCache.get(name);
  if (hit) return hit;
  const buf = readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url));
  fixtureCache.set(name, buf);
  return buf;
};
const logger = createLogger('demo', 'info', { write: () => undefined });
const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;

let handle: HttpServer | undefined;
let port = 0;
beforeAll(async () => {
  port = await boot();
});
afterAll(async () => {
  await handle?.close();
});

async function boot(): Promise<number> {
  handle = await startHttpServer({
    service: 'demo',
    port: 0,
    host: '127.0.0.1',
    logger,
    tls: { cert: fx('test-server.crt'), key: fx('test-server.key'), ca: fx('test-ca.crt') },
    handler: (req, res) => {
      if (requireHttpCaller(req, res, [spiffeId('allowed')])) sendJson(res, HTTP_OK, { ok: true });
    },
  });
  return handle.port;
}

function get(port: number, who?: string): Promise<{ status: number; body: string }> {
  const creds = who ? { cert: fx(`test-${who}.crt`), key: fx(`test-${who}.key`) } : {};
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/x',
        ca: fx('test-ca.crt'),
        servername: 'localhost',
        ...creds,
      },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('requireHttpCaller over mTLS', () => {
  it('allows the permitted SPIFFE id', async () => {
    const res = await get(port, 'allowed');
    expect(res.status).toBe(HTTP_OK);
  });

  it('answers 403 for another SPIFFE id', async () => {
    const res = await get(port, 'other');
    expect(res.status).toBe(HTTP_FORBIDDEN);
    expect(JSON.parse(res.body)).toEqual({
      code: 'caller_not_allowed',
      message: 'caller not allowed',
    });
  });

  it('fails the handshake without a client certificate', async () => {
    await expect(get(port)).rejects.toBeDefined();
  });
});
