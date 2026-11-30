import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Room } from '@magnet/api-contract';
import type { Agent, Api } from '../../api';
import type { Turn } from '../chatState';
import { initialChatState } from '../chatTypes';
import { Conversation } from '../Conversation';
import { RoomPane } from '../RoomPane';
import { useChat } from '../useChat';
import type { CommandContext, SlashCommand } from './types';

const mockSeen: CommandContext[] = [];

jest.mock('./allCommands', () => {
  const { createRegistry } = jest.requireActual('./registry');
  const where: SlashCommand = {
    name: 'where',
    surfaces: ['chat', 'room'],
    description: 'Says where it ran',
    run: (ctx) => {
      mockSeen.push(ctx);
      ctx.notify({ title: `Ran in ${ctx.surface}` });
    },
  };
  return { useCommandRegistry: () => createRegistry([where]) };
});

jest.mock('../useChat', () => {
  const actual = jest.requireActual('../useChat');
  return { ...actual, useChat: jest.fn(actual.useChat) };
});

jest.mock('../useRooms', () => ({
  useRoomMembers: () => ({
    status: 'ready',
    detail: { id: 'R1', title: 'Ops', version: 3, members: [{ agent_id: 'A1' }] },
    retry: jest.fn(),
    setDetail: jest.fn(),
    refresh: jest.fn(),
  }),
}));

const AGENT: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const ROOM = { id: 'R1', title: 'Ops', archived_at: null, lead_agent_id: null } as unknown as Room;
const box = () => screen.getByRole('textbox', { name: 'Message' });

function runWhere(): void {
  fireEvent.change(box(), { target: { value: '/' } });
  expect(screen.getByRole('option', { name: /\/where/ })).toBeInTheDocument();
  fireEvent.keyDown(box(), { key: 'Enter' });
}

beforeEach(() => {
  mockSeen.length = 0;
  (useChat as jest.Mock).mockImplementation(jest.requireActual('../useChat').useChat);
});

describe('slash commands in a room', () => {
  it('runs from the popup with the room context, shows the notice in the thread, posts nothing', () => {
    const send = jest.fn();
    const turn = { id: 'D1', role: 'agent', text: 'hello', agentId: 'A1' } as Turn;
    (useChat as jest.Mock).mockReturnValue({
      state: { ...initialChatState, turns: [turn] },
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
    render(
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
      />,
    );
    runWhere();
    const [ctx] = mockSeen;
    expect(ctx.surface === 'room' && [ctx.room.version, ctx.members, ctx.threadId]).toEqual([
      3,
      [AGENT],
      'R1',
    ]);
    expect(ctx.lastAgentReply()).toBe('hello');
    const thread = screen.getByRole('list', { name: 'Conversation' });
    expect(within(thread).getByText('Ran in room')).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
    expect(box()).toHaveValue('');
  });
});

describe('slash commands in a 1:1 chat', () => {
  it('runs with the agent context and shows the notice under the empty state', async () => {
    const postMessage = jest.fn();
    const api = {
      listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
      listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
      postMessage,
    } as unknown as Api;
    render(
      <Conversation
        agent={AGENT}
        agents={[AGENT]}
        api={api}
        stream={() => () => undefined}
        newId={() => 'NEW'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        onOpenAgentChat={jest.fn()}
      />,
    );
    await act(async () => undefined);
    runWhere();
    const [ctx] = mockSeen;
    expect(ctx.surface === 'chat' && [ctx.agent.id, ctx.threadId]).toEqual(['A1', 'NEW']);
    const output = screen.getByRole('list', { name: 'Command output' });
    expect(within(output).getByText('Ran in chat')).toBeInTheDocument();
    expect(postMessage).not.toHaveBeenCalled();
  });
});
