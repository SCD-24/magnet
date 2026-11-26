import { fireEvent, render, screen } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import type { Agent, Api } from '../api';
import type { Turn } from './chatState';
import { initialChatState } from './chatTypes';
import { RoomPane } from './RoomPane';
import { useChat } from './useChat';

jest.mock('./useChat');
jest.mock('./useRooms', () => ({
  useRoomMembers: () => ({
    status: 'ready',
    detail: { members: [] },
    retry: jest.fn(),
    setDetail: jest.fn(),
    refresh: jest.fn(),
  }),
}));

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const ROOM = { id: 'R1', title: 'Ops', archived_at: null, lead_agent_id: null } as unknown as Room;
const routine = { id: 'RT1', name: 'Daily digest', runThreadId: 'TH-RUN', replyEventId: 'R9' };
const turn = { id: 'D1', role: 'agent', text: 'all quiet', agentId: 'A1', routine } as Turn;

function mockChat() {
  (useChat as jest.Mock).mockReturnValue({
    state: { ...initialChatState, turns: [turn] },
    approvals: { state: { approvals: [], ui: {} } },
    questions: { state: { questions: [], ui: {} } },
    history: 'idle',
    retryHistory: jest.fn(),
    posting: false,
    send: jest.fn(),
    retry: jest.fn(),
    cancelTask: jest.fn(),
    threadId: 'R1',
  });
}

function renderPane(onOpenAgentChat?: jest.Mock) {
  return render(
    <RoomPane
      room={ROOM}
      agents={[AGENT]}
      agent={AGENT}
      api={{} as Api}
      stream={jest.fn()}
      newId={() => 'N'}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
      mobile={false}
      drawer={{ open: false, show: jest.fn(), hide: jest.fn() } as never}
      onOpenAgentChat={onOpenAgentChat}
    />,
  );
}

describe('RoomPane routine delivery', () => {
  beforeEach(mockChat);

  it('opens the run thread at the reply from a routine delivery in a room', () => {
    const onOpenAgentChat = jest.fn();
    renderPane(onOpenAgentChat);
    fireEvent.click(screen.getByRole('button', { name: 'View run of routine Daily digest' }));
    expect(onOpenAgentChat).toHaveBeenCalledWith({
      agentId: 'A1',
      threadId: 'TH-RUN',
      messageId: 'R9',
    });
  });

  it('shows no View run button without onOpenAgentChat', () => {
    renderPane();
    expect(screen.queryByRole('button', { name: /View run/ })).not.toBeInTheDocument();
  });
});
