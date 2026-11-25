import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };

/** An answer from @bolt shown in @atlas's open chat (thread TH1); bolt's task ran in TH2. */
const ITEM = {
  type: 'agent_message' as const,
  id: 'M1',
  thread_id: 'TH1',
  sender_agent_id: 'A2',
  recipient_agent_id: 'A1',
  correlation_id: 'C1',
  hop: 1,
  text: 'review done',
  created_at: '2026-01-02T03:04:05.000Z',
};

async function renderOpenChat(item: object) {
  Element.prototype.scrollIntoView = jest.fn();
  const getLatestThreadEvents = jest.fn().mockImplementation(async (threadId: string) => ({
    events: threadId === 'TH1' ? [item] : [],
    prevBefore: null,
    openTasks: [],
  }));
  const api = {
    getLatestThreadEvents,
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn(),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  } as unknown as Api;
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS, BOLT]}
        api={api}
        stream={() => () => undefined}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        resume={{ threadId: 'TH1', approvalId: 'AP1', agentId: 'A1' } as never}
      />,
    );
  });
  return getLatestThreadEvents;
}

const fetchesOf = (mock: jest.Mock, threadId: string): number =>
  mock.mock.calls.filter((call) => call[0] === threadId).length;

describe('ChatView agent message card link (#464)', () => {
  it('shows no link when the sender thread is unknown', async () => {
    await renderOpenChat(ITEM);
    expect(screen.queryByRole('button', { name: /^View .* chat$/ })).not.toBeInTheDocument();
  });

  it("opens the sender's thread and leaves the open conversation alone", async () => {
    const getLatestThreadEvents = await renderOpenChat({ ...ITEM, sender_thread_id: 'TH2' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: "View @bolt's chat" }));
    });
    expect(screen.getByLabelText('Conversation with @bolt')).toBeInTheDocument();
    expect(fetchesOf(getLatestThreadEvents, 'TH2')).toBe(1);
    expect(fetchesOf(getLatestThreadEvents, 'TH1')).toBe(1);
  });
});
