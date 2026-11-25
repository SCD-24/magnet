import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const RESUME = { approvalId: 'AP1', threadId: 'TH1', agentId: 'A1' };

function makeApi() {
  return {
    getLatestThreadEvents: jest
      .fn()
      .mockResolvedValue({ events: [], prevBefore: null, openTasks: [] }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  };
}

async function renderChat(api: ReturnType<typeof makeApi>, resume?: typeof RESUME) {
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS]}
        api={api as unknown as Api}
        stream={() => () => undefined}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        resume={resume}
      />,
    );
  });
}

describe('ChatView empty state', () => {
  it('fills the composer from a prompt without sending, then hides on send', async () => {
    const api = makeApi();
    await renderChat(api);
    expect(screen.getByText('@atlas is ready')).toBeInTheDocument();
    const chips = screen.getAllByRole('button', { name: /\S/ }).filter((button) => {
      return button.classList.contains('prompt-chip');
    });
    expect(chips.length).toBeGreaterThan(0);
    fireEvent.click(chips[0]);
    const box = screen.getByLabelText('Message');
    expect(box).toHaveValue(chips[0].textContent);
    expect(box).toHaveFocus();
    expect(api.postMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.queryByText('@atlas is ready')).not.toBeInTheDocument();
    expect(api.postMessage).toHaveBeenCalledTimes(1);
  });
});

describe('ChatView failed send', () => {
  it('shows an error bubble whose Retry resends the same text', async () => {
    const api = makeApi();
    api.postMessage.mockRejectedValueOnce(new Error('down'));
    await renderChat(api);
    const box = screen.getByLabelText('Message');
    fireEvent.change(box, { target: { value: 'ship it' } });
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' });
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Error: Could not send your message.');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(api.postMessage).toHaveBeenCalledTimes(2);
    expect(api.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'ship it' }));
  });
});

describe('ChatView history states', () => {
  it('shows a loading state while history is pending, without the empty state', async () => {
    const api = makeApi();
    api.getLatestThreadEvents.mockReturnValue(new Promise(() => undefined));
    await renderChat(api, RESUME);
    expect(screen.getByText('Loading messages…')).toBeInTheDocument();
    expect(screen.queryByText('@atlas is ready')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Message')).toBeInTheDocument();
  });

  it('shows an error with Retry that loads the events', async () => {
    const api = makeApi();
    const reply = { threadId: 'TH1', agentId: 'A1', text: 'old reply' };
    api.getLatestThreadEvents.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({
      events: [{ id: 'R1', type: 'agent.reply', payload: reply }],
      prevBefore: null,
      openTasks: [],
    });
    await renderChat(api, RESUME);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load this conversation.');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(await screen.findByText('old reply')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
