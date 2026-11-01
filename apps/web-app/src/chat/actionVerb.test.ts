import { actionVerb, messageKind } from './actionVerb';

const DIRECT = { hop: 0 };

describe('messageKind', () => {
  it('keeps the hop logic for a room message', () => {
    expect(messageKind({ hop: 0, room_id: 'R1' })).toBe('delegation');
    expect(messageKind({ hop: 1, room_id: 'R1' })).toBe('handoff');
    expect(messageKind({ hop: 7, room_id: 'R1' })).toBe('handoff');
  });

  it('follows the kind of a direct message whatever its hop', () => {
    expect(messageKind({ hop: 3, kind: 'delegation' })).toBe('delegation');
    expect(messageKind({ hop: 3, kind: 'delegation_result' })).toBe('delegation_result');
  });

  it('reads a direct message with in_reply_to as a reply, never a handoff', () => {
    expect(messageKind({ hop: 2, in_reply_to: 'M0' })).toBe('reply');
    expect(messageKind({ hop: 2, kind: 'message', in_reply_to: 'M0' })).toBe('reply');
  });

  it('reads a direct message with no kind and no in_reply_to as a plain message', () => {
    expect(messageKind(DIRECT)).toBe('message');
    expect(messageKind({ hop: 5, in_reply_to: null })).toBe('message');
  });
});

describe('actionVerb', () => {
  it('maps each kind to its phrase', () => {
    expect(actionVerb('delegation')).toBe('delegated to');
    expect(actionVerb('handoff')).toBe('handed off to');
    expect(actionVerb('delegation_result')).toBe('Result from');
    expect(actionVerb('reply')).toBe('replied to');
    expect(actionVerb('message')).toBe('messaged');
  });

  it('falls back to a neutral verb for an unknown kind', () => {
    expect(actionVerb(undefined)).toBe('messaged');
  });
});
