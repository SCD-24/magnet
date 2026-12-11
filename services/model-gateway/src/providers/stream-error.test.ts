import { createServer } from 'node:http';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema } from '../config.js';
import { buildAdapters } from '../main.js';
import { withStreamStatus } from './stream-error.js';
import type { ProviderRequest } from './types.js';

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const silent = { warn: () => undefined } as unknown as Parameters<typeof buildAdapters>[1];

const request: ProviderRequest = {
  model: 'm',
  system: 's',
  context: '',
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
  maxTokens: 16,
  prefixHash: 'h',
  taskId: 't',
};

const auth = { kind: 'api_key', apiKey: 'k' } as const;

async function sseStub(body: string): Promise<string> {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'text/event-stream');
      res.end(body);
    });
  });
  const listening = await listenEphemeral(server);
  closers.push(listening.close);
  return listening.url;
}

describe('withStreamStatus', () => {
  it.each([
    ['anthropic overloaded', { type: 'overloaded_error' }, 529],
    ['anthropic rate limit', { type: 'rate_limit_error' }, 429],
    ['anthropic api error', { error: { error: { type: 'api_error' } } }, 500],
    ['numeric code', { error: { code: 502 } }, 502],
    ['string code', { error: { code: 'server_error' } }, 500],
    ['server_error type', { error: { type: 'server_error' } }, 500],
    ['rate_limit_exceeded type', { error: { type: 'rate_limit_exceeded' } }, 429],
  ])('maps %s', (_name, err, status) => {
    expect((withStreamStatus({ ...err }) as { status?: number }).status).toBe(status);
  });

  it('leaves unknown types without a status', () => {
    const err = {
      type: 'invalid_request_error',
      error: { type: 'invalid_request_error', code: 'context_length_exceeded' },
    };
    expect(withStreamStatus(err)).toEqual(err);
    expect('status' in err).toBe(false);
  });

  it('leaves an existing numeric status untouched', () => {
    const err = { status: 401, type: 'overloaded_error' };
    expect((withStreamStatus(err) as { status: number }).status).toBe(401);
  });
});

describe('adapters with in-stream errors', () => {
  it('anthropic rejects with status 529', async () => {
    const body = `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n`;
    const base = await sseStub(body);
    const adapters = buildAdapters(
      configSchema.parse({
        LOG_LEVEL: 'silent',
        ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'true',
        ANTHROPIC_BASE_URL: base,
      }),
      silent,
    );
    await expect(adapters.anthropic.generate(auth, request)).rejects.toMatchObject({
      status: 529,
    });
  });

  it('openai rejects with status 502', async () => {
    const base = await sseStub(`data: {"error":{"code":502,"message":"x"}}\n\n`);
    const adapters = buildAdapters(
      configSchema.parse({
        LOG_LEVEL: 'silent',
        ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'true',
        OPENAI_BASE_URL: base,
      }),
      silent,
    );
    await expect(adapters.openai.generate(auth, request)).rejects.toMatchObject({ status: 502 });
  });
});
