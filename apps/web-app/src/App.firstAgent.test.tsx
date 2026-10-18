import { fireEvent, render, screen } from '@testing-library/react';
import { App } from './App';
import type { Agent, AgentBootstrapStatus } from './api';

const ASSISTANT: Agent = { id: 'A1', handle: 'sam-agent', status: 'active' };

function renderApp(
  agents: Agent[],
  defaultAgentId: string | null,
  bootstrap: AgentBootstrapStatus,
) {
  const api = {
    getMe: jest.fn().mockResolvedValue({
      userId: 'U',
      username: 'sam',
      defaultAgentId,
      agentBootstrap: bootstrap,
    }),
    bootstrapAgent: jest.fn().mockResolvedValue({ status: 'created', agentId: 'A1' }),
    listAgents: jest.fn().mockResolvedValue({ agents, nextPageToken: null }),
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listModels: jest.fn().mockResolvedValue({ models: [] }),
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
  return api;
}

describe('App first agent', () => {
  it('greets a new user in the empty chat of the Assistant that was created for them', async () => {
    renderApp([ASSISTANT], 'A1', 'created');
    expect(await screen.findByText("Hi, I'm @sam-agent, your assistant")).toBeVisible();
    expect(screen.getByRole('button', { name: 'What can you help me with?' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Welcome to Magnet' })).toBeNull();
    expect(await screen.findByLabelText('Message')).toHaveFocus();
  });

  it('does not greet a returning user whose agent already existed', async () => {
    renderApp([ASSISTANT], 'A1', 'done');
    expect(await screen.findByText('@sam-agent is ready')).toBeVisible();
  });

  it('offers a retry when the first agent could not be set up, then opens the chat', async () => {
    const api = renderApp([], null, 'failed');
    await screen.findByRole('region', { name: 'Welcome to Magnet' });
    expect(screen.getByText(/could not set up your first agent automatically/)).toBeVisible();
    api.listAgents.mockResolvedValue({ agents: [ASSISTANT], nextPageToken: null });
    api.getMe.mockResolvedValue({
      userId: 'U',
      username: 'sam',
      defaultAgentId: 'A1',
      agentBootstrap: 'done',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('@sam-agent is ready')).toBeVisible();
    expect(api.bootstrapAgent).toHaveBeenCalledTimes(1);
  });
});
