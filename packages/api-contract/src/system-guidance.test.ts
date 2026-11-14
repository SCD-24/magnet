import { describe, expect, it } from 'vitest';
import { SYSTEM_GUIDANCE_SECTIONS } from './system-guidance.js';

describe('system guidance defaults', () => {
  it('tell the agent not to repeat a read or command whose output is already in the conversation', () => {
    const computer = SYSTEM_GUIDANCE_SECTIONS.find((s) => s.key === 'computer_use');
    expect(computer?.defaultText).toContain(
      'Do not read a file again, or run a command again, when its output is already in this conversation and nothing has changed since.',
    );
  });

  it('tell the agent to keep text before a tool call to one line and put long explanations in the reply', () => {
    const batching = SYSTEM_GUIDANCE_SECTIONS.find((s) => s.key === 'batching');
    expect(batching?.defaultText).toContain(
      'Keep the text you write before a tool call to one line saying what you are doing; put longer explanations in your final reply.',
    );
  });
});
