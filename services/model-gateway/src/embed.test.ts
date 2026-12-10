import { Code } from '@connectrpc/connect';
import type { EmbedRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import type { Provider } from './config.js';
import type { GenerateDeps } from './deps.js';
import { createEmbed } from './embed.js';
import {
  ID,
  KEY,
  apiKey,
  codeOf,
  errOf,
  fakeStore,
  httpErr,
  sub,
} from './generate.test.helpers.js';
import type { Stored } from './generate.test.helpers.js';
import type { ProviderAdapter } from './providers/types.js';

const SECRET_INPUT = 'my private note about the launch';

type EmbedMock = ReturnType<typeof vi.fn<NonNullable<ProviderAdapter['embed']>>>;

function setup(creds: Record<string, Stored> = { [`${ID}/openai`]: apiKey('sk-openai') }) {
  const lines: string[] = [];
  const log = (o: object, m: string): void => void lines.push(JSON.stringify({ o, m }));
  const embed: EmbedMock = vi.fn(async (_auth, req) => ({
    vectors: req.inputs.map((_t, i) => [i, 0.5, 1]),
    inputTokens: 11,
  }));
  const chat = () => ({ generate: vi.fn(), verify: vi.fn() });
  const adapters = {
    anthropic: chat(),
    openai: { ...chat(), embed },
    openrouter: { ...chat(), embed },
    gemini: { ...chat(), embed },
    chatgpt: chat(),
  };
  const store = fakeStore(creds);
  const sleep = vi.fn(async () => undefined);
  const deps = {
    store,
    adapters,
    oauth: { refresh: vi.fn() },
    subscriptionProviders: ['anthropic', 'openai'] as Provider[],
    defaults: { frontier: [], cheap: [] },
    allowlist: new Set<string>(),
    sleep,
    logger: { info: log, warn: log },
  } as unknown as GenerateDeps;
  return { handler: createEmbed(deps), embed, store, sleep, lines };
}

const req = (over: Partial<EmbedRequest> = {}): EmbedRequest =>
  ({
    userId: ID,
    provider: 'openai',
    model: 'embed-small',
    inputs: [SECRET_INPUT, 'second'],
    ...over,
  }) as EmbedRequest;

describe('Embed', () => {
  it('returns one vector per input from the user own connection', async () => {
    const { handler, embed } = setup();
    const res = await handler(req());
    expect(res.vectors).toEqual([{ values: [0, 0.5, 1] }, { values: [1, 0.5, 1] }]);
    expect(res.dimensions).toBe(3);
    expect(res.inputTokens).toBe(11n);
    expect(embed).toHaveBeenCalledWith(
      { kind: 'api_key', apiKey: 'sk-openai' },
      { model: 'embed-small', inputs: [SECRET_INPUT, 'second'] },
    );
  });

  it('logs metadata only, never an input', async () => {
    const { handler, lines } = setup();
    await handler(req());
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toEqual({
      m: 'embed complete',
      o: {
        userId: ID,
        provider: 'openai',
        model: 'embed-small',
        count: 2,
        dimensions: 3,
        inputTokens: 11,
      },
    });
    expect(lines.join('\n')).not.toContain(SECRET_INPUT);
  });

  const invalid: [string, Partial<EmbedRequest>][] = [
    ['a bad user id', { userId: 'nope' }],
    ['an unknown provider', { provider: 'chatgpt' }],
    ['an empty model', { model: '' }],
    ['a model over 200 characters', { model: 'm'.repeat(201) }],
    ['no inputs', { inputs: [] }],
    ['more than 64 inputs', { inputs: Array.from({ length: 65 }, () => 'x') }],
    ['an empty input', { inputs: ['ok', ''] }],
    ['an input over 8000 characters', { inputs: ['x'.repeat(8001)] }],
  ];

  it.each(invalid)('refuses %s with InvalidArgument before any Vault read', async (_n, over) => {
    const { handler, store, embed } = setup();
    expect(await codeOf(handler(req(over)))).toBe(Code.InvalidArgument);
    expect(store.getConnection).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
  });

  it('accepts the boundary sizes', async () => {
    const { handler } = setup();
    const inputs = Array.from({ length: 64 }, () => 'x'.repeat(8000));
    await expect(handler(req({ model: 'm'.repeat(200), inputs }))).resolves.toBeDefined();
  });

  it('refuses a user without a connection with no_credentials', async () => {
    const { handler, embed } = setup({});
    const err = await errOf(handler(req()));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'no_credentials']);
    expect(embed).not.toHaveBeenCalled();
  });

  it('refuses a provider without an embeddings endpoint with embeddings_unsupported', async () => {
    const { handler } = setup({ [`${ID}/anthropic`]: apiKey() });
    const err = await errOf(handler(req({ provider: 'anthropic' })));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'embeddings_unsupported']);
  });

  it('refuses a subscription credential with embeddings_unsupported, never retried', async () => {
    const { handler, embed, sleep } = setup({ [`${ID}/openai`]: sub() });
    const err = await errOf(handler(req()));
    expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'embeddings_unsupported']);
    expect(embed).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('retries 429 and 5xx with backoff on the same model', async () => {
    const { handler, embed, sleep } = setup();
    embed.mockRejectedValueOnce(httpErr(429)).mockRejectedValueOnce(httpErr(503));
    const res = await handler(req());
    expect(res.vectors).toHaveLength(2);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(embed.mock.calls.map((c) => c[1].model)).toEqual(Array(3).fill('embed-small'));
  });

  it('maps failures like a generate call and never fails over', async () => {
    const cases: [number | undefined, Code][] = [
      [401, Code.Unauthenticated],
      [429, Code.ResourceExhausted],
      [503, Code.Unavailable],
      [undefined, Code.Unavailable],
    ];
    for (const [status, code] of cases) {
      const creds = { [`${ID}/openai`]: apiKey(), [`${ID}/openrouter`]: apiKey('sk-or') };
      const { handler, embed } = setup(creds);
      const failure = status === undefined ? new Error('malformed') : httpErr(status);
      embed.mockRejectedValue(failure);
      expect(await codeOf(handler(req()))).toBe(code);
      const keys = embed.mock.calls.map((c) => (c[0].kind === 'api_key' ? c[0].apiKey : ''));
      expect(new Set(keys)).toEqual(new Set([KEY]));
    }
  });
});
