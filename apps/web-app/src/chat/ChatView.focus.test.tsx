import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent, Api } from '../api';
import { ChatView } from './ChatView';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active', version: 3 };
const BOLT: Agent = { id: 'A2', handle: 'bolt', status: 'active', version: 3 };

async function renderChat(focusComposer?: boolean): Promise<void> {
  const api = {
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    postMessage: jest.fn().mockResolvedValue({ eventId: 'E0' }),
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
        focusComposer={focusComposer}
      />,
    );
  });
}

describe('ChatView focusComposer', () => {
  it('leaves focus alone by default', async () => {
    await renderChat();
    expect(screen.getByLabelText('Message')).not.toHaveFocus();
  });

  it('focuses the first conversation composer when asked', async () => {
    await renderChat(true);
    expect(screen.getByLabelText('Message')).toHaveFocus();
  });

  it('is one-shot: selecting another agent does not refocus the composer', async () => {
    await renderChat(true);
    const rail = screen.getByRole('button', { name: '@bolt' });
    rail.focus();
    await act(async () => {
      fireEvent.click(rail);
    });
    expect(screen.getByLabelText('Conversation with @bolt')).toBeInTheDocument();
    expect(screen.getByLabelText('Message')).not.toHaveFocus();
  });
});
