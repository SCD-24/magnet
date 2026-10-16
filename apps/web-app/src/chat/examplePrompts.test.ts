import { examplePrompts } from './examplePrompts';

describe('examplePrompts', () => {
  it('returns role-specific prompts for a known role', () => {
    const prompts = examplePrompts({ id: '1', handle: 'qa-bot' });
    expect(prompts[0]).toMatch(/test/i);
    expect(examplePrompts({ id: '1', handle: 'qa-bot' })).toEqual(prompts);
  });

  it('differs between roles', () => {
    expect(examplePrompts({ id: '1', handle: 'dev' })).not.toEqual(
      examplePrompts({ id: '2', handle: 'pm' }),
    );
  });

  it('falls back to a generic list of 3 for an unknown role', () => {
    const prompts = examplePrompts({ id: 'x', handle: 'bolt' });
    expect(prompts).toHaveLength(3);
    expect(examplePrompts({ id: 'y', handle: 'atlas' })).toEqual(prompts);
  });

  it('always returns 2-3 prompts', () => {
    for (const handle of ['architect', 'dev', 'qa', 'pm', 'design', 'zzz']) {
      const { length } = examplePrompts({ id: handle, handle });
      expect(length).toBeGreaterThanOrEqual(2);
      expect(length).toBeLessThanOrEqual(3);
    }
  });
});
