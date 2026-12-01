import { fireEvent, render, screen } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import type { Agent, Api } from '../api';
import { initialChatState } from './chatTypes';
import { RoomPane } from './RoomPane';
import { useChat } from './useChat';

jest.mock('./useChat');

const detail = {
  id: 'R1',
  title: 'Ops',
  archived_at: null,
  lead_agent_id: 'A1',
  members: [
    { room_id: 'R1', agent_id: 'A1', wake: 'mention' },
    { room_id: 'R1', agent_id: 'A2', wake: 'mention' },
  ],
};
jest.mock('./useRooms', () => ({
  useRoomMembers: () => ({
    status: 'ready',
    detail,
    retry: jest.fn(),
    setDetail: jest.fn(),
    refresh: jest.fn(),
  }),
}));

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const BEA: Agent = { id: 'A2', handle: 'bea', status: 'active' };
const ROOM = { ...detail } as unknown as Room;
const send = jest.fn();

beforeEach(() => {
  send.mockReset();
  (useChat as jest.Mock).mockReturnValue({
    state: { ...initialChatState, turns: [] },
    approvals: { state: { approvals: [], ui: {} } },
    questions: { state: { questions: [], ui: {} } },
    history: 'idle',
    retryHistory: jest.fn(),
    posting: false,
    send,
    retry: jest.fn(),
    cancelTask: jest.fn(),
    threadId: 'R1',
  });
});

function renderPane() {
  return render(
    <RoomPane
      room={ROOM}
      agents={[ATLAS, BEA]}
      agent={ATLAS}
      api={{} as Api}
      stream={jest.fn()}
      newId={() => 'N'}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
      mobile={false}
      drawer={{ open: false, show: jest.fn(), hide: jest.fn() } as never}
    />,
  );
}

describe('RoomPane empty room', () => {
  it('shows the empty room and a chip fills the composer without sending', () => {
    renderPane();
    expect(screen.getByRole('region', { name: 'Empty room' })).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: '@everyone introduce yourselves in one line each.' }),
    );
    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
    expect(box.value).toBe('@everyone introduce yourselves in one line each.');
    expect(document.activeElement).toBe(box);
    expect(send).not.toHaveBeenCalled();
  });
});
