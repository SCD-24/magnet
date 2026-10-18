import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };

const ITEM = {
  type: 'agent_message' as const,
  id: 'M1',
  thread_id: 'TH1',
  sender_agent_id: 'A1',
  recipient_agent_id: 'A2',
  correlation_id: 'C1',
  hop: 0,
  text: 'please review',
  created_at: '2026-01-02T03:04:05.000Z',
};

describe('ChatView reopen from an agent message card', () => {
  it("opens the recipient's conversation on the card's thread", async () => {
    Element.prototype.scrollIntoView = jest.fn();
    const getThreadEvents = jest.fn().mockImplementation(async (threadId: string) => ({
      events: threadId === 'TH1' ? [ITEM] : [],
      nextAfter: null,
    }));
    const api = {
      getThreadEvents,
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
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: "View @bolt's chat" }));
    });
    expect(screen.getByLabelText('Conversation with @bolt')).toBeInTheDocument();
    expect(getThreadEvents.mock.calls.filter((call) => call[0] === 'TH1')).toHaveLength(2);
  });
});
