import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from './App';
import type { Agent } from './api';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const PENDING_KEY = 'magnet.pendingSettings';
const ME = { userId: 'U', username: 's', defaultAgentId: null, modelProvidersReady: null };

function makeApi() {
  return {
    getMe: jest.fn().mockResolvedValue(ME),
    listAgents: jest.fn().mockResolvedValue({ agents: [ATLAS], nextPageToken: null }),
    listModels: jest.fn().mockResolvedValue({ models: [] }),
    getThreadEvents: jest.fn().mockResolvedValue({ events: [], nextAfter: null }),
    listAgentThreads: jest.fn().mockResolvedValue({ threads: [] }),
    listApprovals: jest.fn().mockResolvedValue({ approvals: [], nextAfter: null }),
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
  };
}

function open(url: string, token: string | null = 'tok') {
  window.history.replaceState({}, '', url);
  const auth = {
    load: jest.fn().mockResolvedValue(token),
    getToken: () => token,
    signIn: jest.fn(),
    signOut: jest.fn(),
    completeSignIn: jest.fn(),
    stepUp: jest.fn(),
    onChange: jest.fn(() => () => undefined),
  };
  render(
    <App auth={auth} api={makeApi() as never} stream={() => () => undefined} newId={() => 'N1'} />,
  );
  return auth;
}

const selected = () => screen.getByRole('tab', { selected: true });

afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.sessionStorage.clear();
});

describe('settings deep link', () => {
  it('opens the About tab and highlights the row', async () => {
    open('/settings#about-app');
    await screen.findByRole('dialog', { name: 'Settings' });
    expect(selected()).toHaveTextContent('About');
    await waitFor(() =>
      expect(document.getElementById('about-app')).toHaveAttribute('data-highlighted'),
    );
    expect(window.location.pathname).toBe('/settings');
  });

  it('opens a tab named in the hash', async () => {
    open('/settings#appearance');
    await screen.findByRole('dialog', { name: 'Settings' });
    expect(selected()).toHaveTextContent('Appearance');
    expect(document.querySelector('[data-highlighted]')).toBeNull();
  });

  it.each(['#notifications', '#notifications-per-agent'])(
    'falls back to Account for the removed %s hash',
    async (hash) => {
      open(`/settings${hash}`);
      await screen.findByRole('dialog', { name: 'Settings' });
      expect(selected()).toHaveTextContent('Account');
      expect(screen.queryByRole('tab', { name: 'Notifications' })).toBeNull();
      expect(document.querySelector('[data-highlighted]')).toBeNull();
    },
  );

  it('opens Account for an unknown hash', async () => {
    open('/settings#nope');
    await screen.findByRole('dialog', { name: 'Settings' });
    expect(selected()).toHaveTextContent('Account');
  });

  it('restores a remembered target after sign-in at /', async () => {
    window.sessionStorage.setItem(PENDING_KEY, 'appearance-theme');
    open('/');
    await screen.findByRole('dialog', { name: 'Settings' });
    expect(selected()).toHaveTextContent('Appearance');
    await waitFor(() => expect(window.sessionStorage.getItem(PENDING_KEY)).toBeNull());
    expect(window.location.pathname + window.location.hash).toBe('/settings#appearance-theme');
  });

  it('remembers the hash when signing in from /settings', async () => {
    const auth = open('/settings#about-app', null);
    await waitFor(() => expect(auth.signIn).toHaveBeenCalled());
    expect(window.sessionStorage.getItem(PENDING_KEY)).toBe('about-app');
  });

  it('resets the URL and storage when closed', async () => {
    open('/settings#about-app');
    await screen.findByRole('dialog', { name: 'Settings' });
    fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.pathname).toBe('/');
    expect(window.location.hash).toBe('');
    expect(window.sessionStorage.getItem(PENDING_KEY)).toBeNull();
  });

  it('leaves settings closed at /', async () => {
    open('/');
    await screen.findByLabelText('Conversation with @atlas');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
