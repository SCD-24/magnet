import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';
import {
  applyCors,
  BodyTooLargeError,
  readJsonBody,
  sendError,
  sendJson,
  startHttpServer,
} from './http.js';
import type { HttpServer } from './http.js';

let handle: HttpServer | undefined;
const logger = createLogger('demo', 'info', { write: () => undefined });
const LIMIT = 16;
const ORIGIN = 'http://app.test';
const HTTP_OK = 200;
const HTTP_TOO_LARGE = 413;
const HTTP_NO_CONTENT = 204;
const HTTP_INTERNAL_ERROR = 500;

afterEach(async () => {
  await handle?.close();
  handle = undefined;
});

async function boot(): Promise<string> {
  handle = await startHttpServer({
    service: 'demo',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler: async (req, res) => {
      if (applyCors(req, res, ORIGIN)) return;
      try {
        sendJson(res, HTTP_OK, { echo: await readJsonBody(req, LIMIT) });
      } catch (err) {
        // Let the shared layer map oversized bodies, so its 413 body is asserted.
        if (err instanceof BodyTooLargeError) throw err;
        sendError(res, 400, 'failed', 'request failed');
      }
    },
  });
  return `http://127.0.0.1:${handle.port}`;
}

describe('startHttpServer', () => {
  it('serves /healthz', async () => {
    const res = await fetch(`${await boot()}/healthz`);
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({ status: 'ok', service: 'demo' });
  });

  it('routes other requests to the handler', async () => {
    const res = await fetch(`${await boot()}/x`, { method: 'POST', body: '{"a":1}' });
    expect(await res.json()).toEqual({ echo: { a: 1 } });
  });

  it('maps an oversized body to 413', async () => {
    const res = await fetch(`${await boot()}/x`, {
      method: 'POST',
      body: JSON.stringify({ a: 'x'.repeat(64) }),
    });
    expect(res.status).toBe(HTTP_TOO_LARGE);
    expect(await res.json()).toEqual({
      code: 'payload_too_large',
      message: 'request body too large',
    });
  });

  it('sendError keeps extra fields but never lets them override code/message', async () => {
    handle = await startHttpServer({
      service: 'demo',
      port: 0,
      host: '127.0.0.1',
      logger,
      handler: (_req, res) => {
        sendError(res, 409, 'version_conflict', 'stale', { code: 'Oops', agent: { id: 'a' } });
      },
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/x`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: 'version_conflict',
      message: 'stale',
      agent: { id: 'a' },
    });
  });

  it('maps a rejected handler to 500', async () => {
    handle = await startHttpServer({
      service: 'demo',
      port: 0,
      host: '127.0.0.1',
      logger,
      handler: async () => {
        throw new Error('boom');
      },
    });
    const res = await fetch(`http://127.0.0.1:${handle.port}/x`);
    expect(res.status).toBe(HTTP_INTERNAL_ERROR);
    expect(await res.json()).toEqual({ code: 'internal_error', message: 'internal server error' });
  });

  it('answers CORS preflight for the configured origin', async () => {
    const res = await fetch(`${await boot()}/x`, {
      method: 'OPTIONS',
      headers: { origin: ORIGIN },
    });
    expect(res.status).toBe(HTTP_NO_CONTENT);
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(res.headers.get('access-control-allow-methods')).toBe('GET,POST,OPTIONS');
    expect(res.headers.get('access-control-allow-headers')).toBe(
      'authorization,content-type,idempotency-key,if-match,if-none-match',
    );
    expect(res.headers.get('access-control-expose-headers')).toBe('etag,content-disposition');
  });
});
