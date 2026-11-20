import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { Agent } from './api';
import { fakeGate } from './gate/gateTestKit';
import { SETTINGS_PAGES } from './settings/settingsRoutes';
import { SETTINGS_ROWS } from './settingsLink';
import { baseAppApi, makeAuth, renderApp } from './test/appHarness';

const ATLAS: Agent = { id: 'A1', handle: 'atlas', status: 'active' };
const PENDING_KEY = 'magnet.pendingSettings';
const ME = { userId: 'U', username: 's', defaultAgentId: null, modelProvidersReady: null };
const BOTH = {
  connected: true,
  authKind: 'api_key' as const,
  keyHint: '…abcd',
  status: 'active' as const,
  connectedAt: null,
  hasApiKey: true,
  hasSubscription: true,
  authMode: 'api_key' as const,
  subscriptionAvailable: true,
};
/** Providers with both credentials (so the auth-mode switches show) and web search on offer. */
const PROVIDERS = {
  providers: [
    { ...BOTH, provider: 'anthropic' },
    { ...BOTH, provider: 'openai' },
  ],
  webSearch: { available: true, connected: false, keyHint: null },
};

const RETRIEVAL = {
  embedding: { embeddings: 'off', version: 0 },
  deploymentModel: null,
  effectiveModel: null,
  indexed: { memory: 0, history: 0, files: 0, skills: 0 },
  pending: 0,
  embedded: 0,
};

function makeApi() {
  return baseAppApi({
    getRetrieval: jest.fn().mockResolvedValue(RETRIEVAL),
    getMe: jest.fn().mockResolvedValue(ME),
    listAgents: jest.fn().mockResolvedValue({ agents: [ATLAS], nextPageToken: null }),
    listModelProviders: jest.fn().mockResolvedValue(PROVIDERS),
  });
}

function open(url: string, token: string | null = 'tok') {
  window.history.replaceState({}, '', url);
  return renderApp({ api: makeApi(), auth: makeAuth(token) });
}

const here = () => window.location.pathname + window.location.hash;
const label = (page: string) => SETTINGS_PAGES.find((p) => p.id === page)?.label ?? '';
const nav = () => screen.getByRole('navigation', { name: 'Settings' });
const current = () => nav().querySelector('[aria-current="page"]');

/** Waits for the settings page to show under the shell, with no dialog. */
async function onPage(page: string): Promise<void> {
  await screen.findByRole('heading', { name: label(page), level: 1 });
  expect(current()).toHaveTextContent(label(page));
  expect(screen.queryByRole('dialog')).toBeNull();
}

afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.sessionStorage.clear();
});

describe('settings deep link', () => {
  it.each(Object.entries(SETTINGS_ROWS))(
    'lands /settings#%s on the %s page with the row highlighted',
    async (row, page) => {
      open(`/settings#${row}`);
      await onPage(page);
      await waitFor(() => expect(document.getElementById(row)).toHaveAttribute('data-highlighted'));
      expect(here()).toBe(`/settings/${page}#${row}`);
    },
  );

  it('lands /settings/<page>#row on its page with the row highlighted', async () => {
    open('/settings/about#about-update');
    await onPage('about');
    await waitFor(() =>
      expect(document.getElementById('about-update')).toHaveAttribute('data-highlighted'),
    );
  });

  it('opens a page named in the hash', async () => {
    open('/settings#appearance');
    await onPage('appearance');
    expect(window.location.pathname).toBe('/settings/appearance');
    expect(document.querySelector('[data-highlighted]')).toBeNull();
  });

  it.each(['#notifications', '#notifications-per-agent'])(
    'falls back to Account for the removed %s hash',
    async (hash) => {
      open(`/settings${hash}`);
      await onPage('account');
      expect(screen.queryByRole('link', { name: 'Notifications' })).toBeNull();
      expect(document.querySelector('[data-highlighted]')).toBeNull();
    },
  );

  it('opens Account for an unknown hash', async () => {
    open('/settings#nope');
    await onPage('account');
    expect(window.location.pathname).toBe('/settings/account');
  });

  it('restores a remembered target after sign-in at /', async () => {
    window.sessionStorage.setItem(PENDING_KEY, '/settings/appearance#appearance-theme');
    open('/');
    await onPage('appearance');
    await waitFor(() => expect(window.sessionStorage.getItem(PENDING_KEY)).toBeNull());
    expect(here()).toBe('/settings/appearance#appearance-theme');
  });

  it('restores a remembered target in the old hash-only form', async () => {
    window.sessionStorage.setItem(PENDING_KEY, 'about-app');
    open('/');
    await onPage('about');
    expect(here()).toBe('/settings/about#about-app');
  });

  it('remembers the link when signing in from /settings', async () => {
    const auth = open('/settings#about-app', null);
    await waitFor(() => expect(auth.signIn).toHaveBeenCalled());
    expect(window.sessionStorage.getItem(PENDING_KEY)).toBe('/settings/about#about-app');
  });

  it('goes back to the chat from the Chat link', async () => {
    open('/settings#about-app');
    await onPage('about');
    fireEvent.click(screen.getByRole('link', { name: '← Chat' }));
    await screen.findByLabelText('Conversation with @atlas');
    expect(screen.queryByRole('navigation', { name: 'Settings' })).toBeNull();
    expect(here()).toBe('/');
  });

  it('leaves settings closed at /', async () => {
    open('/');
    await screen.findByLabelText('Conversation with @atlas');
    expect(screen.queryByRole('navigation', { name: 'Settings' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the destination gate in the app', () => {
  const withGate = (gate: ReturnType<typeof fakeGate>) => ({ ...makeApi(), gate });

  it('opens the Account page at the skip-all question after its step-up returns', async () => {
    const resume = { approvalId: '', threadId: '', returnTo: 'settings', skipAll: true };
    renderApp({ api: withGate(fakeGate('enforce')), auth: makeAuth('tok'), resume });
    await onPage('account');
    await screen.findByRole('group', { name: 'Turn on skip all approvals?' });
    expect(screen.getByText(/verified/i)).toBeInTheDocument();
  });

  it('the banner link opens the Account page at the switch', async () => {
    renderApp({ api: withGate(fakeGate('enforce', true)), auth: makeAuth('tok') });
    fireEvent.click(await screen.findByRole('link', { name: 'Change this setting' }));
    await onPage('account');
    await waitFor(() =>
      expect(document.getElementById('skip-all')).toHaveAttribute('data-highlighted'),
    );
    expect(here()).toBe('/settings/account#skip-all');
  });

  it('shows nothing new when the Guard says off', async () => {
    const gate = fakeGate('off', true);
    window.history.replaceState({}, '', '/settings#account');
    renderApp({ api: withGate(gate), auth: makeAuth('tok') });
    await onPage('account');
    await waitFor(() => expect(gate.status).toHaveBeenCalled());
    expect(document.getElementById('skip-all')).toBeNull();
    expect(document.getElementById('destination-allowlist')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Change this setting' })).toBeNull();
  });
});
