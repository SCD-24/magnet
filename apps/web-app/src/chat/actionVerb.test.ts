import { actionVerb, messageKind } from './actionVerb';

describe('messageKind', () => {
  it('treats hop 0 as a delegation and later hops as handoffs', () => {
    expect(messageKind(0)).toBe('delegation');
    expect(messageKind(1)).toBe('handoff');
    expect(messageKind(7)).toBe('handoff');
  });
});

describe('actionVerb', () => {
  it('maps each kind to its phrase', () => {
    expect(actionVerb('delegation')).toBe('delegated to');
    expect(actionVerb('handoff')).toBe('handed off to');
  });

  it('falls back to a neutral verb for an unknown kind', () => {
    expect(actionVerb(undefined)).toBe('messaged');
  });
});
