import { MessageRole } from '@magnet/guard-proto';
import type { GenerateRequest } from '@magnet/guard-proto';
import { Code } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import type { GenerateDeps } from './deps.js';
import { codeOf, lastRequest, okReply, req, setup } from './generate.test.helpers.js';

const catalogWith = (supports: boolean): GenerateDeps['catalog'] =>
  ({
    list: vi.fn(),
    has: vi.fn(),
    priceOf: vi.fn(),
    maxOutputOf: vi.fn(),
    supportsEffortOf: vi.fn(() => supports),
    contextLengthOf: vi.fn(),
  }) as unknown as GenerateDeps['catalog'];

const reasoning = (provider: string, opaqueState: string) => ({
  block: { case: 'reasoning', value: { provider, text: 't', opaqueState } },
});

describe('Generate effort', () => {
  it('passes the effort when the catalogue says the model supports it', async () => {
    const generate = vi.fn(async () => okReply);
    const catalog = catalogWith(true);
    const { handler, adapters } = setup(generate, undefined, catalog);
    await handler(req({ effort: 'high' } as Partial<GenerateRequest>));
    expect(lastRequest(adapters.anthropic.generate).effort).toBe('high');
    expect(catalog!.supportsEffortOf).toHaveBeenCalledWith(
      'anthropic',
      expect.objectContaining({ kind: 'api_key' }),
      'big',
    );
  });

  it('sends no effort for an unsupported model, an unset effort, or no catalogue', async () => {
    const generate = vi.fn(async () => okReply);
    const unsupported = setup(generate, undefined, catalogWith(false));
    await unsupported.handler(req({ effort: 'low' } as Partial<GenerateRequest>));
    expect(lastRequest(unsupported.adapters.anthropic.generate)).not.toHaveProperty('effort');
    const unset = setup(generate, undefined, catalogWith(true));
    await unset.handler(req());
    expect(lastRequest(unset.adapters.anthropic.generate)).not.toHaveProperty('effort');
    const bare = setup(generate);
    await bare.handler(req({ effort: 'low' } as Partial<GenerateRequest>));
    expect(lastRequest(bare.adapters.anthropic.generate)).not.toHaveProperty('effort');
  });

  it('rejects an effort other than low, medium or high', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler } = setup(generate, undefined, catalogWith(true));
    const bad = req({ effort: 'max' } as Partial<GenerateRequest>);
    expect(await codeOf(handler(bad))).toBe(Code.InvalidArgument);
    expect(generate).not.toHaveBeenCalled();
  });
});

describe('Generate reasoning round-trip', () => {
  it('sends reasoning only to the provider that produced it, dropping the rest', async () => {
    const generate = vi.fn(async () => okReply);
    const { handler, adapters } = setup(generate);
    const messages = [
      { role: MessageRole.USER, text: 'q' },
      {
        role: MessageRole.ASSISTANT,
        text: '',
        blocks: [
          reasoning('anthropic', 'mine'),
          reasoning('openai', 'theirs'),
          { block: { case: 'text', value: 'a' } },
        ],
      },
      { role: MessageRole.USER, text: 'more' },
    ];
    await handler(req({ messages } as unknown as Partial<GenerateRequest>));
    expect(lastRequest(adapters.anthropic.generate).messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'reasoning', provider: 'anthropic', text: 't', opaque_state: 'mine' },
        { type: 'text', text: 'a' },
      ],
    });
  });

  it('returns reasoning as a reasoning block tagged with the answering provider', async () => {
    const generate = vi.fn(async () => ({
      ...okReply,
      content: [
        { type: 'reasoning' as const, text: 'hmm', opaque_state: 'S' },
        { type: 'text' as const, text: 'ok' },
      ],
    }));
    const { handler } = setup(generate);
    const res = await handler(req());
    expect(res.text).toBe('ok');
    expect(res.blocks[0]).toEqual({
      block: { case: 'reasoning', value: { provider: 'anthropic', text: 'hmm', opaqueState: 'S' } },
    });
  });
});
