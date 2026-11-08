import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from './logger.js';
import {
  applyCors,
  BodyTooLargeError,
  readJsonBody,
  readJsonOr413,
  sendError,
  sendJson,
  requireHttpCaller,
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

beforeEach(() => {
  vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
});

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  vi.unstubAllEnvs();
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

describe('requireHttpCaller', () => {
  const noPeer = { socket: {} } as IncomingMessage;
  const fakeRes = (): ServerResponse =>
    ({ writeHead: vi.fn(), end: vi.fn() }) as unknown as ServerResponse;

  it('denies with 403 without a peer when the opt-in is off', () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '');
    const res = fakeRes();
    expect(requireHttpCaller(noPeer, res, [])).toBe(false);
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.anything());
  });

  it('denies with 403 without a peer in production even with the opt-in', () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    vi.stubEnv('NODE_ENV', 'production');
    const res = fakeRes();
    expect(requireHttpCaller(noPeer, res, [])).toBe(false);
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.anything());
  });

  it('allows a missing peer with the opt-in', () => {
    expect(requireHttpCaller(noPeer, fakeRes(), [])).toBe(true);
  });
});

describe('startHttpServer', () => {
  it('refuses to start with the opt-in in production', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() =>
      startHttpServer({ service: 'demo', port: 0, logger, handler: () => undefined }),
    ).toThrow(/MAGNET_INSECURE_DEV_AUTH/);
  });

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

describe('readJsonOr413', () => {
  const asReq = (...chunks: string[]): IncomingMessage =>
    Readable.from(chunks.map((c) => Buffer.from(c))) as unknown as IncomingMessage;
  const fakeRes = (): ServerResponse =>
    ({ writeHead: vi.fn(), end: vi.fn() }) as unknown as ServerResponse;

  it('resolves to the parsed value for a valid body', async () => {
    const res = fakeRes();
    expect(await readJsonOr413(asReq('{"a":', '1}'), res, LIMIT)).toEqual({ a: 1 });
    expect(res.writeHead).not.toHaveBeenCalled();
  });

  it('resolves to undefined for malformed JSON without answering', async () => {
    const res = fakeRes();
    expect(await readJsonOr413(asReq('{nope'), res, LIMIT)).toBeUndefined();
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });

  it('resolves to undefined for an empty body', async () => {
    const res = fakeRes();
    expect(await readJsonOr413(asReq(), res, LIMIT)).toBeUndefined();
    expect(res.writeHead).not.toHaveBeenCalled();
  });

  it('maps a literal JSON null to undefined so null stays the 413 sentinel', async () => {
    expect(await readJsonOr413(asReq('null'), fakeRes(), LIMIT)).toBeUndefined();
  });

  it('answers 413 and resolves to null for an oversized body', async () => {
    const res = fakeRes();
    expect(await readJsonOr413(asReq('x'.repeat(LIMIT + 1)), res, LIMIT)).toBeNull();
    expect(res.writeHead).toHaveBeenCalledWith(HTTP_TOO_LARGE, expect.anything());
    expect(res.end).toHaveBeenCalledWith(
      JSON.stringify({ code: 'payload_too_large', message: 'request body too large' }),
    );
  });

  it('rethrows stream errors', async () => {
    const req = new Readable({
      read() {
        this.destroy(new Error('socket reset'));
      },
    }) as unknown as IncomingMessage;
    await expect(readJsonOr413(req, fakeRes(), LIMIT)).rejects.toThrow('socket reset');
  });
});
