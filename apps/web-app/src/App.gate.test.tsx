import { fireEvent, screen, waitFor } from '@testing-library/react';
import { findComposer } from './test/composer';
import { baseAppApi, renderApp } from './test/appHarness';

const ATLAS = { id: 'A1', handle: 'atlas', status: 'active' };
const GATE_TEXT = 'Connect a model provider to start using your agents.';
const CONNECT = 'Connect a model provider';
const BLANK_ROW = {
  provider: 'anthropic',
  connected: false,
  authKind: null,
  keyHint: null,
  status: null,
  connectedAt: null,
  hasApiKey: false,
  hasSubscription: false,
  authMode: null,
  subscriptionAvailable: false,
};
const CONNECTED_ROW = { ...BLANK_ROW, connected: true, authKind: 'api_key', status: 'active' };

function renderWith(ready: boolean | null | undefined, agents: unknown[] = [ATLAS], more = {}) {
  const api = baseAppApi({
    getMe: jest.fn().mockResolvedValue({
      userId: 'U',
      username: 's',
      defaultAgentId: null,
      modelProvidersReady: ready,
    }),
    listAgents: jest.fn().mockResolvedValue({ agents, nextPageToken: null }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    listAllRoutines: jest.fn().mockResolvedValue([]),
    getNotificationPrefs: jest.fn().mockResolvedValue({
      quietStartMin: null,
      quietEndMin: null,
      timezone: 'UTC',
      batchWindowSecs: 300,
    }),
    ...more,
  });
  renderApp({ api });
}

const accountMenu = () => screen.getByRole('button', { name: /Account menu/ });

describe('App model provider gate', () => {
  it('shows the normal chat layout with the setup card and a locked composer', async () => {
    renderWith(false);
    expect(await screen.findByRole('heading', { name: CONNECT })).toBeVisible();
    expect(screen.getByRole('navigation', { name: 'Agents' })).toBeVisible();
    expect(accountMenu()).toBeVisible();
    expect(screen.getByTestId('chat-pane').style.display).toBe('contents');
    expect(screen.getByLabelText('Message')).toBeDisabled();
    expect(document.querySelector('.account-fallback')).toBeNull();
  });

  it('opens the Model providers settings from the setup card', async () => {
    renderWith(false);
    fireEvent.click(await screen.findByRole('button', { name: CONNECT }));
    expect(await screen.findByRole('heading', { name: 'Model providers' })).toBeVisible();
  });

  it('shows the setup card with the account menu when there are no agents', async () => {
    renderWith(false, []);
    expect(await screen.findByText(GATE_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(/no agents yet/)).toBeNull();
    expect(accountMenu()).toBeVisible();
  });

  it('keeps the wrapper layout-transparent when not gated', async () => {
    renderWith(true);
    await findComposer();
    expect(screen.getByTestId('chat-pane').style.display).toBe('contents');
  });

  it.each([true, null, undefined])('does not block when ready is %s', async (ready) => {
    renderWith(ready);
    expect(await findComposer()).toBeEnabled();
    expect(screen.queryByText(GATE_TEXT)).toBeNull();
  });

  it('enables the same composer when the providers report ready', async () => {
    const put = jest.fn().mockResolvedValue({});
    const listModelProviders = jest
      .fn()
      .mockResolvedValueOnce({ providers: [BLANK_ROW] })
      .mockResolvedValue({ providers: [CONNECTED_ROW] });
    renderWith(false, [ATLAS], {
      listModelProviders,
      putProviderApiKey: put,
    });
    const composer = await findComposer();
    expect(composer).toBeDisabled();
    fireEvent.click(await screen.findByRole('button', { name: CONNECT }));
    fireEvent.click((await screen.findAllByRole('button', { name: /^Add key/ }))[0]);
    fireEvent.change(await screen.findByLabelText('API key'), { target: { value: 'sk-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    await waitFor(() => expect(composer).toBeEnabled());
    expect(screen.getByLabelText('Message')).toBe(composer);
  });
});
