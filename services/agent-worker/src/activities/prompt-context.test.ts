import type { RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { COMPUTER_UNAVAILABLE_NOTICE, promptContext } from './prompt-context.js';

const base: RunContext = { turns: [], memoryItems: [] };

describe('promptContext computer notice', () => {
  it('says nothing about computers when the deployment can run them', () => {
    expect(promptContext(base)).toBe('');
    expect(promptContext({ ...base, computerUnavailable: false })).toBe('');
  });

  it('tells the agent computers are not available yet, so it neither claims nor promises one', () => {
    const text = promptContext({ ...base, computerUnavailable: true });
    expect(text).toBe(COMPUTER_UNAVAILABLE_NOTICE);
    expect(text).toContain("aren't available on this deployment yet");
    expect(text).toContain('Do not claim you have one');
  });

  it('follows the known facts and teammates', () => {
    const text = promptContext({
      turns: [],
      memoryItems: [{ kind: 'fact', content: 'likes tea', scope: 'user' }],
      self: { handle: 'coord', title: 'Coordinator' },
      teammates: [],
      computerUnavailable: true,
    });
    const parts = text.split('\n\n');
    expect(parts[0]).toBe('Known facts:\n- likes tea');
    expect(parts[1]).toContain('<teammates>');
    expect(parts[2]).toBe(COMPUTER_UNAVAILABLE_NOTICE);
  });
});
