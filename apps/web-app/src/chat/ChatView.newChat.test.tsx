import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };
const PAST = {
  thread_id: 'TH9',
  last_event_id: 'E1',
  last_activity_at: '2026-01-02T03:04:05.000Z',
};

function makeApi() {
  return {
    getLatestThreadEvents: jest.fn().mockImplementation(async (threadId: string) => ({
      events:
        threadId === 'TH9'
          ? [
              {
                id: 'R1',
                type: 'agent.reply',
                payload: { threadId, text: 'last time', agentId: 'A1' },
              },
            ]
          : [],
      prevBefore: null,
      openTasks: [],
    })),
    listAgentThreads: jest
      .fn()
      .mockImplementation(async (agentId: string) => ({ threads: agentId === 'A1' ? [PAST] : [] })),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  };
}

async function renderChat(api: ReturnType<typeof makeApi>) {
  let n = 0;
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS, BOLT]}
        api={api as unknown as Api}
        stream={() => () => undefined}
        newId={() => `ID${String(++n)}`}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
      />,
    );
  });
}

beforeEach(() => window.localStorage.clear());

describe('ChatView New chat', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = jest.fn();
  });

  it('shows the latest thread, then New chat starts a fresh one', async () => {
    const api = makeApi();
    await renderChat(api);
    expect(screen.getByText('last time')).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    });
    expect(screen.queryByText('last time')).not.toBeInTheDocument();
    expect(screen.getByText('@atlas is ready')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();
    expect(api.listAgentThreads).toHaveBeenCalledTimes(1);
    const box = screen.getByLabelText('Message');
    fireEvent.change(box, { target: { value: 'hello' } });
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' });
    });
    expect(api.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'hello', threadId: expect.not.stringMatching(/^TH9$/) }),
    );
  });

  it('offers no New chat button on an empty thread', async () => {
    const api = makeApi();
    await renderChat(api);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '@bolt' }));
    });
    expect(screen.getByText('@bolt is ready')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();
  });

  it('reopens the latest thread when returning to the agent', async () => {
    const api = makeApi();
    await renderChat(api);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '@bolt' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '@atlas' }));
    });
    expect(screen.getByText('last time')).toBeInTheDocument();
  });
});
