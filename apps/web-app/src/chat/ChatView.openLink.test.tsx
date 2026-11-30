import { act, render } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };

function setup() {
  Element.prototype.scrollIntoView = jest.fn();
  const getLatestThreadEvents = jest
    .fn()
    .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] });
  const api = {
    getLatestThreadEvents,
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn(),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  } as unknown as Api;
  const view = (openAgent?: {
    id: string;
    nonce: number;
    link?: { threadId: string; messageId: string };
  }) => (
    <ChatView
      agents={[ATLAS, BOLT]}
      api={api}
      stream={() => () => undefined}
      newId={() => 'ID'}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
      openAgent={openAgent}
    />
  );
  return { getLatestThreadEvents, view };
}

const fetched = (mock: jest.Mock, threadId: string): boolean =>
  mock.mock.calls.some((call) => call[0] === threadId);

describe('ChatView open request with a thread (a fork notice)', () => {
  it('opens that thread of the agent, not a fresh one', async () => {
    const { getLatestThreadEvents, view } = setup();
    let screen: ReturnType<typeof render> | undefined;
    await act(async () => {
      screen = render(view());
    });
    await act(async () => {
      screen?.rerender(view({ id: 'A2', nonce: 1, link: { threadId: 'FORK', messageId: '' } }));
    });
    expect(fetched(getLatestThreadEvents, 'FORK')).toBe(true);
  });
});
