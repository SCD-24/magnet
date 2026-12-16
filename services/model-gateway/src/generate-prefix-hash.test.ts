import { describe, expect, it, vi } from 'vitest';
import { OTHER, lastRequest, okReply, req, setup } from './generate.test.helpers.js';

/**
 * #16: the OpenAI `prompt_cache_key` is the request's `prefixHash`. After the prompt split `system`
 * is the shared base, so agents with the same tools and base share the key, and a profile edit
 * (which only moves `context`) never changes it.
 */
const TOOL = 'platform.v1.ToolSpec' as const;

describe('Generate prefix hash', () => {
  const tools = [
    { $typeName: TOOL, name: 'exec', description: 'run', inputSchemaJson: '{"type":"object"}' },
    { $typeName: TOOL, name: 'files', description: 'read', inputSchemaJson: '{"type":"object"}' },
  ];
  const hashOf = async (over: Parameters<typeof req>[0]): Promise<string> => {
    const generate = vi.fn(async () => okReply);
    const { handler, adapters } = setup(generate);
    await handler(req(over));
    return lastRequest(adapters.anthropic.generate).prefixHash;
  };

  it('is the same for two agents with the same base and tools, whatever their profile', async () => {
    const a = await hashOf({ system: 'base', tools, context: 'You are @a.\n\nBe brief.' });
    const b = await hashOf({
      ...{ system: 'base', tools, agentId: OTHER, taskId: 'other-task' },
      context: 'You are @b.\n\nBe long.',
    });
    expect(b).toBe(a);
  });

  it('does not move when only the profile in context is edited', async () => {
    const before = await hashOf({ system: 'base', tools, context: 'Instructions v1' });
    const after = await hashOf({ system: 'base', tools, context: 'Instructions v2' });
    expect(after).toBe(before);
  });

  it('moves when the base or the tools change, so two bases never share a key', async () => {
    const base = await hashOf({ system: 'base', tools });
    expect(await hashOf({ system: 'base v2', tools })).not.toBe(base);
    expect(await hashOf({ system: 'base', tools: tools.slice(0, 1) })).not.toBe(base);
  });
});
