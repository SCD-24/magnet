import {
  clearLastConversation,
  lastConversationKey,
  readLastConversation,
  writeLastConversation,
} from './lastConversation';

beforeEach(() => window.localStorage.clear());

afterEach(() => jest.restoreAllMocks());

describe('last conversation storage', () => {
  it('round-trips an agent and a room under the per-user key, and clears it', () => {
    expect(lastConversationKey('ann')).toBe('magnet.chat.last.ann');
    writeLastConversation('ann', { type: 'agent', id: 'A1' });
    expect(readLastConversation('ann')).toEqual({ type: 'agent', id: 'A1' });
    writeLastConversation('ann', { type: 'room', id: 'R1' });
    expect(readLastConversation('ann')).toEqual({ type: 'room', id: 'R1' });
    clearLastConversation('ann');
    expect(readLastConversation('ann')).toBeUndefined();
  });

  it('keeps users apart', () => {
    writeLastConversation('ann', { type: 'agent', id: 'A1' });
    expect(readLastConversation('bob')).toBeUndefined();
    clearLastConversation('bob');
    expect(readLastConversation('ann')).toEqual({ type: 'agent', id: 'A1' });
  });

  it.each([
    '{not json',
    'null',
    '"A1"',
    '[]',
    '{"type":"thread","id":"A1"}',
    '{"type":"agent"}',
    '{"type":"room","id":7}',
    '{"type":"room","id":""}',
  ])('reads %s as nothing', (stored) => {
    window.localStorage.setItem(lastConversationKey('ann'), stored);
    expect(readLastConversation('ann')).toBeUndefined();
  });

  it('never throws when storage does', () => {
    const fail = (): never => {
      throw new Error('denied');
    };
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(fail);
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(fail);
    jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(fail);
    expect(readLastConversation('ann')).toBeUndefined();
    expect(() => writeLastConversation('ann', { type: 'agent', id: 'A1' })).not.toThrow();
    expect(() => clearLastConversation('ann')).not.toThrow();
  });
});
