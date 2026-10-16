import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spiffeId } from '@magnet/service-kit';
import { WebhookRejected, type ChannelAdapter } from './adapters/types.js';
import { configSchema } from './config.js';
import { start } from './main.js';
import type { Gateway } from './main.js';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_UNAVAILABLE = 503;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_LARGE = 413;
const OVERSIZE_BYTES = 300 * 1024;
const FIXTURES = '../../../packages/service-kit/src/__fixtures__/';
const fixturePath = (name: string): string =>
  fileURLToPath(new URL(`${FIXTURES}${name}`, import.meta.url));
const fixture = (name: string): Buffer => readFileSync(fixturePath(name));

const verify = vi.fn<ChannelAdapter['verify']>(() => true);
const inbound = vi.fn(() => Promise.resolve());
const parse = vi.fn<ChannelAdapter['parse']>(() => ({
  type: 'message',
  kind: 'slack',
  externalUserId: 'U1',
  conversationKey: 'k',
  conversationRef: 'r',
  text: 'hi',
  display: 'd',
  address: 'a',
}));
const slack: ChannelAdapter = {
  kind: 'slack',
  verify,
  parse,
  render: () => ({}),
  send: () => Promise.resolve(),
};

let gateway: Gateway;
beforeAll(async () => {
  const config = configSchema.parse({
    PORT: '0',
    INTERNAL_PORT: '0',
    LOG_LEVEL: 'silent',
    GATEWAY_TLS_CERT: fixturePath('test-server.crt'),
    GATEWAY_TLS_KEY: fixturePath('test-server.key'),
    GATEWAY_TLS_CA: fixturePath('test-ca.crt'),
  });
  gateway = await start(config, {
    adapters: { slack },
    allowedCallers: [spiffeId('allowed')],
    inbound,
  });
});
afterAll(async () => {
  await gateway.close();
});

const post = (path: string, body = '{}'): Promise<Response> =>
  fetch(`http://127.0.0.1:${gateway.port}${path}`, { method: 'POST', body });

function internalPost(who: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: gateway.internalPort,
        path: '/internal/notify',
        method: 'POST',
        ca: fixture('test-ca.crt'),
        servername: 'localhost',
        cert: fixture(`test-${who}.crt`),
        key: fixture(`test-${who}.key`),
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end('{}');
  });
}

describe('public webhook server', () => {
  it('404s unknown and disabled channels', async () => {
    const res = await post('/channels/nope/webhook');
    expect(res.status).toBe(HTTP_NOT_FOUND);
    expect(await res.json()).toEqual({ code: 'not_found', message: 'not found' });
    expect((await post('/channels/teams/webhook')).status).toBe(HTTP_NOT_FOUND);
  });

  it('401s when verification fails', async () => {
    verify.mockReturnValueOnce(false);
    const res = await post('/channels/slack/webhook');
    expect(res.status).toBe(HTTP_UNAUTHORIZED);
    expect(await res.json()).toEqual({
      code: 'unauthorized',
      message: 'authentication required',
    });
  });

  it('413s oversize bodies', async () => {
    const res = await post('/channels/slack/webhook', 'x'.repeat(OVERSIZE_BYTES));
    expect(res.status).toBe(HTTP_TOO_LARGE);
  });

  it('acks verified events and hands them to inbound', async () => {
    expect((await post('/channels/slack/webhook')).status).toBe(HTTP_OK);
    expect(inbound).toHaveBeenCalledTimes(1);
  });

  it('maps synchronous parse throws to their status (rejected) or 400', async () => {
    parse.mockImplementationOnce(() => {
      throw new WebhookRejected(HTTP_UNAVAILABLE);
    });
    expect((await post('/channels/slack/webhook')).status).toBe(HTTP_UNAVAILABLE);
    parse.mockImplementationOnce(() => {
      throw new Error('malformed');
    });
    expect((await post('/channels/slack/webhook')).status).toBe(HTTP_BAD_REQUEST);
  });
});

describe('internal mTLS server', () => {
  it('403s callers other than the allowed one', async () => {
    expect(await internalPost('other')).toBe(HTTP_FORBIDDEN);
  });

  it('lets the allowed caller through to the notify handler', async () => {
    expect(await internalPost('allowed')).not.toBe(HTTP_FORBIDDEN);
  });
});
