import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from './App';
import type { Agent } from './api';
import { findComposer } from './test/composer';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };

function renderApp(agents: Agent[], created?: Agent) {
  const api = {
    getMe: jest.fn().mockResolvedValue({ userId: 'U', username: 'sam', defaultAgentId: null }),
    listAgents: jest.fn().mockResolvedValue({ agents, nextPageToken: null }),
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listModels: jest.fn().mockResolvedValue({ models: [] }),
    createAgent: jest.fn().mockResolvedValue(created),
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

async function createFrom(role: RegExp): Promise<void> {
  fireEvent.click(await screen.findByRole('radio', { name: role }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  });
}

describe('App new agent flow', () => {
  it('opens the created first agent with the composer focused', async () => {
    const api = renderApp([], { id: 'A9', handle: '@dev-agent', status: 'active' });
    fireEvent.click(await screen.findByRole('button', { name: 'Create your first agent' }));
    await createFrom(/Dev/);
    expect(await screen.findByLabelText('Message')).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Welcome to Magnet' })).toBeNull();
    expect(api.createAgent).toHaveBeenCalledWith({
      handle: 'dev-agent',
      role: 'dev',
      title: 'Developer',
    });
  });

  it('adds a new agent to the rail via Ctrl+N and focuses its composer, without a reload', async () => {
    const api = renderApp([ATLAS], { id: 'A9', handle: '@qa-agent', status: 'active' });
    await findComposer();
    fireEvent.keyDown(document, { key: 'n', ctrlKey: true });
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeVisible();
    await createFrom(/QA/);
    const rail = screen.getByRole('navigation', { name: 'Agents' });
    expect(within(rail).getByRole('button', { name: /@qa-agent/ })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(await screen.findByLabelText('Message')).toHaveFocus();
    expect(api.listAgents).toHaveBeenCalledTimes(1);
  });

  it('opens the modal from the sidebar button', async () => {
    renderApp([ATLAS]);
    await findComposer();
    fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
    expect(await screen.findByRole('dialog', { name: 'New agent' })).toBeVisible();
  });
});
