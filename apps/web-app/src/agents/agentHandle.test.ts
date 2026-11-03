import { HANDLE_MAX, validateHandle } from './agentHandle';
import {
  BUILTIN_AGENT_TEMPLATE_KEYS,
  BUILTIN_AGENT_TEMPLATES,
} from '@magnet/api-contract/agent-templates';
import { SCRATCH, startOptions } from './agentRoles';

describe('validateHandle', () => {
  it.each(['dev-1', 'abc', 'a1b', 'a'.repeat(HANDLE_MAX), 'my-agent-2'])('accepts %s', (handle) => {
    expect(validateHandle(handle)).toBeNull();
  });

  it.each([
    ['ab', 'Use 3-32 characters.'],
    ['', 'Use 3-32 characters.'],
    ['a'.repeat(HANDLE_MAX + 1), 'Use 3-32 characters.'],
    ['Dev-1', 'Use lowercase letters, digits and hyphens only.'],
    ['my agent', 'Use lowercase letters, digits and hyphens only.'],
    ['my_agent', 'Use lowercase letters, digits and hyphens only.'],
    ['@dev', 'Use lowercase letters, digits and hyphens only.'],
    ['-dev', 'Do not start or end with a hyphen.'],
    ['dev-', 'Do not start or end with a hyphen.'],
  ])('rejects %j', (handle, message) => {
    expect(validateHandle(handle)).toBe(message);
  });
});

describe('startOptions', () => {
  it('suggests valid handles for the built-in definitions and Start from scratch', () => {
    const templates = BUILTIN_AGENT_TEMPLATES.map((t) => ({
      ...t,
      builtin: true,
      customized: false,
    }));
    const options = startOptions(templates);
    expect(options.map((option) => option.key)).toEqual([...BUILTIN_AGENT_TEMPLATE_KEYS, SCRATCH]);
    for (const option of options) {
      expect(validateHandle(option.suggestedHandle)).toBeNull();
      expect(option.description).not.toBe('');
    }
  });
});
