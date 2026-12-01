import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import type { Agent, Api } from '../api';
import { initialChatState } from './chatTypes';
import { RoomPane, type RoomPaneProps } from './RoomPane';
import { useChat } from './useChat';

jest.mock('./useChat');

const detail = {
  id: 'R1',
  title: 'Ops',
  archived_at: null,
  lead_agent_id: 'A1',
  members: [{ room_id: 'R1', agent_id: 'A1', wake: 'mention' }],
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
const NEW: Agent = { id: 'A9', handle: 'newbie', status: 'active' };
const ROOM = { ...detail } as unknown as Room;

beforeEach(() => {
  (useChat as jest.Mock).mockReturnValue({
    state: { ...initialChatState, turns: [] },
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
});

function paneProps(agents: Agent[], over: Partial<RoomPaneProps>): RoomPaneProps {
  return {
    room: ROOM,
    agents,
    agent: ATLAS,
    api: { putRoomMember: jest.fn().mockResolvedValue(detail.members[0]) } as unknown as Api,
    stream: jest.fn(),
    newId: () => 'N',
    stepUp: jest.fn(),
    onUnauthorized: jest.fn(),
    mobile: false,
    drawer: { open: false, show: jest.fn(), hide: jest.fn() } as never,
    ...over,
  };
}

describe('RoomPane New agent from an empty room', () => {
  it('adds the created agent to the room and puts the caret in the composer', async () => {
    let created: (agent: Agent) => void = () => undefined;
    const onNewAgentThen = jest.fn((cb: (agent: Agent) => void) => {
      created = cb;
    });
    const props = paneProps([ATLAS], { onNewAgentThen, onNewAgent: jest.fn() });
    const view = render(<RoomPane {...props} />);
    expect(screen.getByText('The new agent joins this room.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    expect(onNewAgentThen).toHaveBeenCalledTimes(1);
    expect(props.onNewAgent).not.toHaveBeenCalled();
    // The modal creates the agent: the session lists it, then the callback runs.
    await act(async () => {
      view.rerender(<RoomPane {...{ ...props, agents: [ATLAS, NEW] }} />);
      created(NEW);
    });
    expect(props.api.putRoomMember).toHaveBeenCalledWith('R1', 'A9', 'mention');
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message' }));
  });

  it('waits for the session to list the agent before adding it', async () => {
    let created: (agent: Agent) => void = () => undefined;
    const props = paneProps([ATLAS], {
      onNewAgentThen: (cb) => {
        created = cb;
      },
    });
    const view = render(<RoomPane {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    await act(async () => created(NEW));
    expect(props.api.putRoomMember).not.toHaveBeenCalled();
    await act(async () => {
      view.rerender(<RoomPane {...{ ...props, agents: [ATLAS, NEW] }} />);
    });
    expect(props.api.putRoomMember).toHaveBeenCalledTimes(1);
  });

  it('keeps the plain New agent when the host gives no then-callback', () => {
    const onNewAgent = jest.fn();
    render(<RoomPane {...paneProps([ATLAS], { onNewAgent })} />);
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    expect(onNewAgent).toHaveBeenCalledTimes(1);
  });

  it('says the add failed, and Add retries and clears the line', async () => {
    let created: (agent: Agent) => void = () => undefined;
    const putRoomMember = jest
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(detail.members[0]);
    const props = paneProps([ATLAS], {
      onNewAgentThen: (cb) => {
        created = cb;
      },
      api: { putRoomMember } as unknown as Api,
    });
    const view = render(<RoomPane {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    await act(async () => {
      view.rerender(<RoomPane {...{ ...props, agents: [ATLAS, NEW] }} />);
      created(NEW);
    });
    expect(screen.getByText("Couldn't add @newbie. Try again.")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add @newbie to Ops' }));
    });
    expect(putRoomMember).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Couldn't add @newbie. Try again.")).toBeNull();
  });
});
