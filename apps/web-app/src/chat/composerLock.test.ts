import type { Agent } from '../api';
import type { Chat } from './useChat';
import { archivedChatProps, archivedProps, providerLockProps } from './composerLock';

const REASON = 'Connect a model provider to send messages.';
const ARCHIVED: Agent = { id: 'A1', handle: 'atlas', status: 'archived' };

function lock(gated: boolean, archived: boolean) {
  return {
    ...providerLockProps(gated),
    ...archivedChatProps({ archived } as Chat),
    ...archivedProps(archived ? ARCHIVED : { ...ARCHIVED, status: 'active' }, '@atlas'),
  };
}

describe('composer lock', () => {
  it('leaves the composer alone when not gated', () => {
    expect(providerLockProps(false)).toEqual({});
  });

  it('disables with the provider reason when gated', () => {
    expect(lock(true, false)).toEqual({ disabled: true, disabledReason: REASON });
  });

  it('lets an archived reason override the provider reason', () => {
    expect(lock(true, true).disabledReason).toMatch(/archived/i);
    expect(lock(true, true).disabledReason).not.toBe(REASON);
  });
});
