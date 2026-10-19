import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, DEFAULT_ANTHROPIC_BASE_URL, DEFAULT_OPENAI_BASE_URL } from './config.js';
import { buildAdapters, start } from './main.js';
import type { ProviderRequest } from './providers/types.js';

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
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

/** Local stub that records requests and answers every path with `body`. */
async function stub(body: unknown): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const anthropicReply = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'm',
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
};

const openaiReply = {
  id: 'c1',
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
};

describe('buildAdapters base URLs', () => {
  it('sends Anthropic generate and verify to ANTHROPIC_BASE_URL', async () => {
    const { base, seen } = await stub({ ...anthropicReply, data: [], has_more: false });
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
  });

  it('sends OpenAI generate and verify to OPENAI_BASE_URL', async () => {
    const { base, seen } = await stub({ ...openaiReply, object: 'list', data: [] });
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
