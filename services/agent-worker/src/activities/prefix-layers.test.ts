import { describe, expect, it } from 'vitest';
import { stepCallLogEntrySchema } from '@magnet/runtime-contracts';
import { MessageRole, TaskClass } from '@magnet/guard-proto';
import { firstChangedLayer, prefixLayers } from './prefix-layers.js';
import type { GenerateRequest } from './step-request.js';

const INSTRUCTIONS = 'Always answer in haiku, secret-marker-7731.';

const toolA = { name: 'alpha', description: 'first', inputSchemaJson: '{"type":"object"}' };
const toolB = {
  name: 'beta',
  description: 'second',
  inputSchemaJson: '{"type":"object","properties":{"a":{"type":"string"},"b":{"type":"number"}}}',
};

function request(over: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    userId: 'u',
    agentId: 'a',
    taskId: 't',
    taskClass: TaskClass.COORDINATOR,
    system: INSTRUCTIONS,
    provider: '',
    model: '',
    context: 'stable context',
    messages: [
      { role: MessageRole.USER, text: 'hi' },
      { role: MessageRole.ASSISTANT, text: 'hello' },
      { role: MessageRole.USER, text: 'and now?' },
    ],
    maxTokens: 0,
    tools: [toolA, toolB],
    ...over,
  };
}

describe('prefixLayers', () => {
  it('salts every layer with the user and the agent', () => {
    const base = prefixLayers(request());
    for (const other of [
      request({ userId: 'u2' }),
      request({ agentId: 'a2' }),
      // The ids are length-prefixed: moving a character between them is another scope.
      request({ userId: 'ua', agentId: '' }),
    ]) {
      const salted = prefixLayers(other);
      for (const layer of ['tools', 'system', 'context', 'messages'] as const) {
        expect(salted[layer]).not.toBe(base[layer]);
      }
    }
    expect(prefixLayers(request({ userId: 'u', agentId: 'ab' }))).not.toEqual(
      prefixLayers(request({ userId: 'ua', agentId: 'b' })),
    );
  });

  it('gives the same hashes for the same request rendered twice', () => {
    expect(prefixLayers(request())).toEqual(prefixLayers(request()));
  });

  it('hashes each layer as 16 lowercase hex characters', () => {
    for (const hash of Object.values(prefixLayers(request())))
      expect(hash).toMatch(/^[0-9a-f]{16}$/);
  });

  it('gives the same tools hash when the tools come in another order', () => {
    const reordered = prefixLayers(request({ tools: [toolB, toolA] }));
    expect(reordered).toEqual(prefixLayers(request()));
  });

  it('gives the same tools hash when a schema lists its keys in another order', () => {
    const shuffled = {
      ...toolB,
      inputSchemaJson:
        '{"properties":{"b":{"type":"number"},"a":{"type":"string"}},"type":"object"}',
    };
    expect(prefixLayers(request({ tools: [toolA, shuffled] })).tools).toBe(
      prefixLayers(request()).tools,
    );
  });

  it('changes only the tools hash when a tool changes', () => {
    const changed = prefixLayers(request({ tools: [toolA, { ...toolB, description: 'other' }] }));
    const same = prefixLayers(request());
    expect(changed.tools).not.toBe(same.tools);
    expect({ ...changed, tools: '' }).toEqual({ ...same, tools: '' });
  });

  it('changes only the system hash when the instructions change', () => {
    const before = prefixLayers(request());
    const after = prefixLayers(request({ system: ` Be brief.` }));
    expect(after.system).not.toBe(before.system);
    expect({ ...after, system: '' }).toEqual({ ...before, system: '' });
  });

  it('changes only the context hash when the context changes', () => {
    const before = prefixLayers(request());
    const after = prefixLayers(request({ context: 'other context' }));
    expect(after.context).not.toBe(before.context);
    expect({ ...after, context: '' }).toEqual({ ...before, context: '' });
  });

  it('changes only the messages hash when a message is appended', () => {
    const req = request();
    const next = request({
      messages: [...req.messages, { role: MessageRole.ASSISTANT, text: 'fine' }],
    });
    const before = prefixLayers(req);
    const after = prefixLayers(next);
    expect(after.messages).not.toBe(before.messages);
    expect({ ...after, messages: '' }).toEqual({ ...before, messages: '' });
  });

  it('leaves the messages hash alone when only the last message changes', () => {
    const req = request();
    const last = { role: MessageRole.USER, text: 'something else' };
    const next = request({ messages: [...req.messages.slice(0, -1), last] });
    expect(prefixLayers(next).messages).toBe(prefixLayers(req).messages);
  });

  it('hashes a request without messages or tools', () => {
    const layers = prefixLayers(request({ messages: [], tools: [] }));
    expect(stepCallLogEntrySchema.shape.layers.safeParse(layers).success).toBe(true);
  });
});

describe('firstChangedLayer', () => {
  const base = {
    tools: 'a'.repeat(16),
    system: 'b'.repeat(16),
    context: 'c'.repeat(16),
    messages: 'd'.repeat(16),
  };
  const other = 'e'.repeat(16);

  it('is none when nothing changed', () => {
    expect(firstChangedLayer(base, { ...base })).toBe('none');
  });

  it('names the first changed layer in request order', () => {
    expect(firstChangedLayer(base, { ...base, messages: other })).toBe('messages');
    expect(firstChangedLayer(base, { ...base, context: other, messages: other })).toBe('context');
    expect(firstChangedLayer(base, { ...base, system: other, messages: other })).toBe('system');
    expect(firstChangedLayer(base, { ...base, tools: other, system: other })).toBe('tools');
  });
});

describe('call log entry with layers', () => {
  const entry = {
    round: 0,
    provider: 'p',
    model: 'm',
    inputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 1,
    pricingKnown: false,
    at: 1,
    durationMs: 1,
  };

  it('carries no prompt text once serialised', () => {
    const layers = prefixLayers(request());
    const parsed = stepCallLogEntrySchema.parse({ ...entry, layers, firstChangedLayer: 'none' });
    const json = JSON.stringify(parsed);
    for (const text of [INSTRUCTIONS, 'secret-marker-7731', 'stable context', 'hello', 'alpha']) {
      expect(json).not.toContain(text);
    }
  });
});
