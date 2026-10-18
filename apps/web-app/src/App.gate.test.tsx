import { fireEvent, render, screen } from '@testing-library/react';
import { App } from './App';
import { findComposer } from './test/composer';

const ATLAS = { id: 'A1', handle: 'atlas', status: 'active' };
const GATE_TEXT = 'Connect a model provider to start using your agents.';

function renderWith(ready: boolean | null | undefined, agents: unknown[] = [ATLAS]) {
  const api = {
    getMe: jest.fn().mockResolvedValue({
      userId: 'U',
      username: 's',
      defaultAgentId: null,
      modelProvidersReady: ready,
    }),
    listAgents: jest.fn().mockResolvedValue({ agents, nextPageToken: null }),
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

describe('App model provider gate', () => {
  it('blocks chat and opens settings when not ready', async () => {
    renderWith(false);
    expect(await screen.findByText(GATE_TEXT)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Connect a model provider' }));
    expect(await screen.findByRole('heading', { name: 'Model providers' })).toBeVisible();
  });

  it('shows the gate before the no-agents message', async () => {
    renderWith(false, []);
    expect(await screen.findByText(GATE_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(/no agents yet/)).toBeNull();
  });

  it('keeps the chat mounted but hidden behind the gate', async () => {
    renderWith(false);
    expect(await screen.findByText(GATE_TEXT)).toBeInTheDocument();
    const pane = screen.getByTestId('chat-pane');
    expect(pane.style.display).toBe('none');
    expect(pane).toContainElement(screen.getByLabelText('Message', { selector: '*' }));
  });

  it('keeps the wrapper layout-transparent when not gated', async () => {
    renderWith(true);
    await findComposer();
    expect(screen.getByTestId('chat-pane').style.display).toBe('contents');
  });

  it.each([true, null, undefined])('does not block when ready is %s', async (ready) => {
    renderWith(ready);
    expect(await findComposer()).toBeInTheDocument();
    expect(screen.queryByText(GATE_TEXT)).toBeNull();
  });
});
