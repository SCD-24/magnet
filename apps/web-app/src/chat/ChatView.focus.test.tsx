import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };
const APPROVAL: StepUpState = { approvalId: 'AP1', threadId: 'T-APPROVAL', agentId: 'A1' };

interface RenderOptions {
  focusComposer?: boolean;
  resume?: StepUpState;
  focus?: StepUpState;
}

function makeApi() {
  return {
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    listAgentThreads: jest.fn().mockImplementation(async (agentId: string) => ({
      threads:
        agentId === 'A1'
          ? [
              {
                thread_id: 'TH-ATLAS',
                last_event_id: 'E1',
                last_activity_at: '2026-01-02T03:04:05.000Z',
              },
            ]
          : [],
    })),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
  };
}

async function renderChat(options: RenderOptions = {}) {
  const api = makeApi();
  await act(async () => {
    render(
      <ChatView
        agents={[ATLAS, BOLT]}
        api={api as unknown as Api}
        stream={() => () => undefined}
        newId={() => 'ID'}
        stepUp={jest.fn()}
        onUnauthorized={jest.fn()}
        {...options}
      />,
    );
  });
  return api;
}

async function clickAgent(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

describe('ChatView focusComposer', () => {
  it('leaves focus alone by default', async () => {
    await renderChat();
    expect(screen.getByLabelText('Message')).not.toHaveFocus();
  });

  it('focuses the first conversation composer when asked', async () => {
    await renderChat({ focusComposer: true });
    expect(screen.getByLabelText('Message')).toHaveFocus();
  });

  it('is one-shot: selecting another agent does not refocus the composer', async () => {
    await renderChat({ focusComposer: true });
    const rail = screen.getByRole('button', { name: '@bolt' });
    rail.focus();
    await act(async () => {
      fireEvent.click(rail);
    });
    expect(screen.getByLabelText('Conversation with @bolt')).toBeInTheDocument();
    expect(screen.getByLabelText('Message')).not.toHaveFocus();
  });
});

describe('ChatView approval thread of another agent', () => {
  it('opens atlas on the approval thread it is linked to', async () => {
    const api = await renderChat({ focus: APPROVAL });
    expect(api.getThreadEvents).toHaveBeenCalledWith('T-APPROVAL', expect.anything());
  });

  it.each([
    ['focus', { focus: APPROVAL }],
    ['resume', { resume: APPROVAL }],
  ])('does not send a click on bolt into atlas approval thread (%s link)', async (_kind, link) => {
    const api = await renderChat(link);
    api.getThreadEvents.mockClear();
    await clickAgent('@bolt');
    expect(api.listAgentThreads).toHaveBeenCalledWith('A2', { limit: 1 });
    expect(api.getThreadEvents).not.toHaveBeenCalledWith('T-APPROVAL', expect.anything());
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hi' } });
    await act(async () => {
      fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    });
    expect(api.postMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }));
    expect(api.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'T-APPROVAL' }),
    );
  });

  it('re-selecting atlas after bolt opens its own latest thread, not the approval thread', async () => {
    const api = await renderChat({ focus: APPROVAL });
    await clickAgent('@bolt');
    api.getThreadEvents.mockClear();
    await clickAgent('@atlas');
    expect(api.listAgentThreads).toHaveBeenCalledWith('A1', { limit: 1 });
    expect(api.getThreadEvents).toHaveBeenCalledWith('TH-ATLAS', expect.anything());
    expect(api.getThreadEvents).not.toHaveBeenCalledWith('T-APPROVAL', expect.anything());
  });
});
