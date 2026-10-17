import { HANDLE_MAX, validateHandle } from './agentHandle';
import { ROLE_OPTIONS } from './agentRoles';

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

describe('ROLE_OPTIONS', () => {
  it('lists the six roles with valid suggested handles', () => {
    expect(ROLE_OPTIONS.map((option) => option.label)).toEqual([
      'Coordinator',
      'Dev',
      'Design',
      'QA',
      'PM',
      'Custom',
    ]);
    for (const option of ROLE_OPTIONS) {
      expect(validateHandle(option.suggestedHandle)).toBeNull();
      expect(option.description).not.toBe('');
    }
  });
});
