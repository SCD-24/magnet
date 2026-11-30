import { openChatFor } from './openChatFor';

const link = { agentId: 'A1', threadId: 'T2', messageId: '' };

describe('openChatFor', () => {
  it('leaves every full-page view, then opens the agent on the thread', () => {
    const order: string[] = [];
    const openExisting = jest.fn(() => void order.push('open'));
    const parts = {
      settingsRoute: { leave: () => void order.push('settings') },
      reviewRoute: { leave: () => void order.push('review') },
      sharedRoute: { hide: () => void order.push('shared') },
      newAgent: { openExisting },
    };
    // The routes are partial test doubles: only the calls under test exist.
    openChatFor(parts as unknown as Parameters<typeof openChatFor>[0])(link);
    expect(order).toEqual(['settings', 'review', 'shared', 'open']);
    expect(openExisting).toHaveBeenCalledWith('A1', link);
  });
});
