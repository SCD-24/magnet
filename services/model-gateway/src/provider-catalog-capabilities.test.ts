import { describe, expect, it, vi } from 'vitest';
import { createProviderCatalog } from './provider-catalog.js';
import type { Credential } from './vault.js';

const key = (): Credential => ({ kind: 'api_key', apiKey: 'k', keyHint: '', connectedAt: 1 });
const sub = (): Credential => ({
  kind: 'subscription',
  accessToken: 'oauth-token',
  refreshToken: 'r',
  expiresAt: 1,
  label: 'l',
  connectedAt: 1,
  status: 'active',
});
const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

function setup(responder: () => Response, openaiBaseUrl = 'https://oai.test') {
  const fetchFn = vi.fn(async () => responder());
  const catalog = createProviderCatalog({
    fetch: fetchFn as unknown as typeof fetch,
    now: () => 1_000,
    openrouterBaseUrl: 'https://or.test/api/v1',
    anthropicBaseUrl: 'https://ant.test',
    openaiBaseUrl,
    logger: { warn: vi.fn() },
  });
  return { catalog, fetchFn };
}

const orModel = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  context_length: 8192,
  architecture: { output_modalities: ['text'] },
  supported_parameters: ['tools'],
  ...over,
});

describe('ProviderCatalog effort support and context length', () => {
  const caps = (models: { model: string; supportsEffort?: boolean; contextLength?: number }[]) =>
    models.map((m) => [m.model, m.supportsEffort, m.contextLength]);

  it('openrouter: effort only when supported_parameters lists reasoning', async () => {
    const reasoning = { supported_parameters: ['tools', 'reasoning'] };
    const data = [orModel('a/think', reasoning), orModel('a/plain')];
    const { catalog } = setup(() => json({ data }));
    expect(caps((await catalog.list('openrouter', key())).models)).toEqual([
      ['a/think', true, 8192],
      ['a/plain', false, 8192],
    ]);
    expect(catalog.supportsEffortOf('openrouter', key(), 'a/think')).toBe(true);
  });

  it('anthropic: context from max_input_tokens, else the model map; effort by model', async () => {
    const data = [
      { id: 'claude-opus-5-5', max_input_tokens: 900_000 },
      { id: 'claude-haiku-4-5-20251001' },
      { id: 'claude-3-5-haiku-20241022' },
    ];
    const { catalog } = setup(() => json({ data, has_more: false }));
    expect(caps((await catalog.list('anthropic', key())).models)).toEqual([
      ['claude-opus-5-5', true, 900_000],
      ['claude-haiku-4-5-20251001', true, 200_000],
      ['claude-3-5-haiku-20241022', false, undefined],
    ]);
  });

  it('openai first party: effort and context from the model map', async () => {
    const data = [{ id: 'gpt-5' }, { id: 'gpt-4o' }, { id: 'gpt-5-chat-latest' }];
    const { catalog } = setup(() => json({ data }), 'https://api.openai.com');
    expect(caps((await catalog.list('openai', key())).models)).toEqual([
      ['gpt-5', true, 400_000],
      ['gpt-4o', false, 128_000],
      ['gpt-5-chat-latest', false, undefined],
    ]);
  });

  it('openai-compatible base (vLLM): no effort, context only from max_model_len', async () => {
    const data = [{ id: 'gpt-5', max_model_len: 32_768 }, { id: 'o3' }];
    const { catalog } = setup(() => json({ data }));
    expect(caps((await catalog.list('openai', key())).models)).toEqual([
      ['gpt-5', false, 32_768],
      ['o3', false, undefined],
    ]);
    expect(catalog.supportsEffortOf('openai', key(), 'o3')).toBe(false);
    expect(catalog.contextLengthOf('openai', key(), 'o3')).toBeUndefined();
  });

  it('cold cache: the model map for anthropic and first-party openai, never a fetch', () => {
    const { catalog, fetchFn } = setup(() => json({}));
    expect(catalog.supportsEffortOf('anthropic', key(), 'claude-sonnet-4-5')).toBe(true);
    expect(catalog.contextLengthOf('anthropic', key(), 'claude-sonnet-5-5')).toBe(1_000_000);
    expect(catalog.supportsEffortOf('openai', sub(), 'gpt-5')).toBe(true);
    expect(catalog.contextLengthOf('openai', sub(), 'gpt-5.5')).toBe(1_050_000);
    expect(catalog.supportsEffortOf('openai', key(), 'gpt-5')).toBe(false);
    expect(catalog.supportsEffortOf('openrouter', key(), 'a/think')).toBe(false);
    expect(catalog.contextLengthOf('openrouter', key(), 'a/think')).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
