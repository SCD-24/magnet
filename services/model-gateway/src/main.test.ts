import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { listenEphemeral } from '@magnet/service-kit/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configSchema, DEFAULT_ANTHROPIC_BASE_URL, DEFAULT_OPENAI_BASE_URL } from './config.js';
import { buildAdapters, start } from './main.js';
import type { ProviderRequest } from './providers/types.js';

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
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

/**
 * Local stub that records requests. GETs are answered with `body` as JSON;
 * POSTs (generate, which streams) with `sse` as a server-sent event stream.
 */
async function stub(body: unknown, sse = ''): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    req.resume();
    req.on('end', () => {
      if (req.method === 'POST') {
        res.setHeader('content-type', 'text/event-stream');
        res.end(sse);
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    });
  });
  const listening = await listenEphemeral(server);
  closers.push(listening.close);
  return { base: listening.url, seen };
}

/** Encodes `[event, data]` pairs as an SSE body (event name omitted when empty). */
function sseBody(events: [string, unknown][]): string {
  return events
    .map(([event, data]) => {
      const payload = typeof data === 'string' ? data : JSON.stringify(data);
      return `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`;
    })
    .join('');
}

const anthropicStream = sseBody([
  [
    'message_start',
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'm',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
  ],
  [
    'content_block_start',
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ],
  [
    'content_block_delta',
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  ],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  [
    'message_delta',
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
  ],
  ['message_stop', { type: 'message_stop' }],
]);

const chunk = { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm' };
const openaiStream = sseBody([
  [
    '',
    {
      ...chunk,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
    },
  ],
  ['', { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }],
  [
    '',
    { ...chunk, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ],
  ['', '[DONE]'],
]);

describe('buildAdapters base URLs', () => {
  it('sends Anthropic generate and verify to ANTHROPIC_BASE_URL', async () => {
    const { base, seen } = await stub({ data: [], has_more: false }, anthropicStream);
    const config = configSchema.parse({ LOG_LEVEL: 'silent', ANTHROPIC_BASE_URL: base });
    const { anthropic } = buildAdapters(config, silent);
    const auth = { kind: 'api_key', apiKey: 'sk-ant-test' } as const;
    const reply = await anthropic.generate(auth, request);
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);
    await anthropic.verify(auth);
    expect(seen.map((s) => `${s.method} ${s.url.split('?')[0]}`)).toEqual([
      'POST /v1/messages',
      'GET /v1/models',
    ]);
    expect(seen.every((s) => s.headers['x-api-key'] === 'sk-ant-test')).toBe(true);
    expect(seen.every((s) => s.headers.authorization === undefined)).toBe(true);
    expect(seen.every((s) => s.headers['anthropic-version'] === '2023-06-01')).toBe(true);
  });

  it('sends Anthropic oauth as a bearer token with the oauth beta and pinned version', async () => {
    const { base, seen } = await stub({ data: [], has_more: false }, anthropicStream);
    const config = configSchema.parse({ LOG_LEVEL: 'silent', ANTHROPIC_BASE_URL: base });
    const { anthropic } = buildAdapters(config, silent);
    const auth = { kind: 'oauth', accessToken: 'oat-test' } as const;
    await anthropic.generate(auth, request);
    await anthropic.verify(auth);
    expect(seen.map((s) => s.headers)).toEqual([
      expect.objectContaining({
        authorization: 'Bearer oat-test',
        'anthropic-beta': 'oauth-2025-04-20',
        'anthropic-version': '2023-06-01',
      }),
      expect.objectContaining({ authorization: 'Bearer oat-test' }),
    ]);
    expect(seen.every((s) => s.headers['x-api-key'] === undefined)).toBe(true);
  });

  it('sends OpenAI generate and verify to OPENAI_BASE_URL', async () => {
    const { base, seen } = await stub({ object: 'list', data: [] }, openaiStream);
    const config = configSchema.parse({ LOG_LEVEL: 'silent', OPENAI_BASE_URL: base });
    const { openai } = buildAdapters(config, silent);
    const auth = { kind: 'api_key', apiKey: 'sk-oai-test' } as const;
    const reply = await openai.generate(auth, request);
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);
    await openai.verify(auth);
    expect(seen.map((s) => `${s.method} ${s.url.split('?')[0]}`)).toEqual([
      'POST /v1/chat/completions',
      'GET /v1/models',
    ]);
    expect(seen.every((s) => s.headers.authorization === 'Bearer sk-oai-test')).toBe(true);
  });

  it('tolerates trailing slashes without doubling /v1', async () => {
    const a = await stub({ data: [], has_more: false });
    const o = await stub({ object: 'list', data: [] });
    const config = configSchema.parse({
      LOG_LEVEL: 'silent',
      ANTHROPIC_BASE_URL: `${a.base}//`,
      OPENAI_BASE_URL: `${o.base}/`,
    });
    const { anthropic, openai } = buildAdapters(config, silent);
    await anthropic.verify({ kind: 'api_key', apiKey: 'k' });
    await openai.verify({ kind: 'api_key', apiKey: 'k' });
    expect(a.seen.map((s) => s.url.split('?')[0])).toEqual(['/v1/models']);
    expect(o.seen.map((s) => s.url.split('?')[0])).toEqual(['/v1/models']);
  });

  it('defaults to the public provider hosts', () => {
    const config = configSchema.parse({ LOG_LEVEL: 'silent' });
    expect(config.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com');
    expect(config.OPENAI_BASE_URL).toBe('https://api.openai.com');
    expect(config.GEMINI_BASE_URL).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
    expect(DEFAULT_ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com');
    expect(DEFAULT_OPENAI_BASE_URL).toBe('https://api.openai.com');
    expect(() => buildAdapters(config, silent)).not.toThrow();
  });
});

describe('model-gateway', () => {
  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start(configSchema.parse({ PORT: '0', LOG_LEVEL: 'silent' }));
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'model-gateway' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  it('builds deps and starts gRPC when Vault is configured (no operator keys)', async () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1'); // plaintext gRPC (no TLS)
    const config = configSchema.parse({
      PORT: '0',
      GRPC_PORT: '0',
      LOG_LEVEL: 'silent',
      VAULT_ADDR: 'http://127.0.0.1:1',
      VAULT_TOKEN: 't',
    });
    const handle = await start(config);
    try {
      expect(handle.grpcPort).toBeGreaterThan(0);
    } finally {
      await handle.close();
    }
  });
});

describe('buildAdapters gemini (stubbed fetch, no sockets)', () => {
  const auth = { kind: 'api_key', apiKey: 'AIza-test-key' } as const;
  const BASE = 'https://gem.test/v1beta/openai';

  function stubFetch() {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        calls.push({ url: u, init: init ?? {} });
        if (u.endsWith('/chat/completions')) {
          return new Response(openaiStream, { headers: { 'content-type': 'text/event-stream' } });
        }
        if (u.endsWith('/embeddings')) {
          const data = [{ index: 0, embedding: [0.1, 0.2] }];
          return Response.json({ data, usage: { prompt_tokens: 3 } });
        }
        return Response.json({ object: 'list', data: [] });
      }),
    );
    return calls;
  }

  it('sends generate, verify and embed to GEMINI_BASE_URL with a bearer key only', async () => {
    const calls = stubFetch();
    const config = configSchema.parse({ LOG_LEVEL: 'silent', GEMINI_BASE_URL: BASE + '/' });
    const { gemini } = buildAdapters(config, silent);
    const reply = await gemini.generate(auth, { ...request, model: 'gemini-2.5-flash' });
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);
    await gemini.verify(auth);
    await gemini.embed?.(auth, { model: 'gemini-embedding-001', inputs: ['a'] });
    expect(calls.map((c) => `${c.init.method ?? 'GET'} ${c.url}`)).toEqual([
      `POST ${BASE}/chat/completions`,
      `GET ${BASE}/models`,
      `POST ${BASE}/embeddings`,
    ]);
    for (const { url, init } of calls) {
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer AIza-test-key');
      expect(headers.get('x-goog-api-key')).toBeNull();
      expect(url).not.toMatch(/key=|AIza/);
    }
  });

  it('sends only parameters Gemini takes in the generate body', async () => {
    const calls = stubFetch();
    const config = configSchema.parse({ LOG_LEVEL: 'silent', GEMINI_BASE_URL: BASE });
    const { gemini } = buildAdapters(config, silent);
    await gemini.generate(auth, { ...request, model: 'gemini-2.5-pro', effort: 'low' });
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      model: 'gemini-2.5-pro',
      reasoning_effort: 'low',
      max_tokens: 16,
    });
    for (const k of ['session_id', 'prompt_cache_key', 'max_completion_tokens', 'reasoning']) {
      expect(body).not.toHaveProperty(k);
    }
  });
});
