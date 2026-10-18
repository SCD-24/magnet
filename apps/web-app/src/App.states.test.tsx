import { fireEvent, render, screen } from '@testing-library/react';
import { App } from './App';

const ATLAS = { id: 'A1', handle: 'atlas', status: 'active' };

function renderWith(listAgents: jest.Mock) {
  const api = {
    getMe: jest.fn().mockResolvedValue({ userId: 'U', username: 's', defaultAgentId: null }),
    listAgents,
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    listModels: jest.fn().mockResolvedValue({ models: [] }),
    listAllRoutines: jest.fn().mockResolvedValue([]),
    getNotificationPrefs: jest.fn().mockResolvedValue({
      quietStartMin: null,
      quietEndMin: null,
      timezone: 'UTC',
      batchWindowSecs: 300,
    }),
  };
  const auth = {
    load: jest.fn().mockResolvedValue('tok'),
    getToken: () => 'tok',
    signIn: jest.fn(),
    signOut: jest.fn(),
    completeSignIn: jest.fn(),
    stepUp: jest.fn(),
    onChange: jest.fn(() => () => undefined),
  };
  render(<App auth={auth} api={api as never} stream={() => () => undefined} newId={() => 'N1'} />);
}

describe('App loading and error states', () => {
  it('shows a skeleton rail while the agents load', async () => {
    renderWith(jest.fn().mockReturnValue(new Promise(() => undefined)));
    expect(await screen.findByText('Loading agents…')).toHaveAttribute('role', 'status');
    expect(screen.getByRole('navigation', { name: 'Agents' })).toHaveAttribute('aria-busy', 'true');
  });

  it('shows an error with Retry when the agents fail to load, then recovers', async () => {
    const listAgents = jest
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue({ agents: [ATLAS], nextPageToken: null });
    renderWith(listAgents);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your agents.');
    expect(document.querySelector('.chat')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Conversation with @atlas')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
