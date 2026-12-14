import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError, type ModelProviderStatus } from '../api';
import { resolveSettingsTarget } from '../settingsLink';
import { ModelProvidersSection } from './ModelProvidersSection';

const CONNECTED = {
  connected: true,
  authKind: 'api_key' as const,
  keyHint: '…abcd',
  status: 'active' as const,
  connectedAt: null,
  hasApiKey: true,
  hasSubscription: false,
  authMode: 'api_key' as const,
  subscriptionAvailable: true,
};
const BOTH = { ...CONNECTED, hasSubscription: true };
const PLAIN = { ...CONNECTED, connected: false, authKind: null, keyHint: null, status: null };

function rows(
  anthropic: Partial<ModelProviderStatus> = {},
  openai: Partial<ModelProviderStatus> = {},
): ModelProviderStatus[] {
  return [
    { ...PLAIN, hasApiKey: false, provider: 'anthropic', ...anthropic },
    { ...PLAIN, hasApiKey: false, provider: 'openai', ...openai },
    { ...PLAIN, hasApiKey: false, provider: 'openrouter', subscriptionAvailable: false },
  ];
}

function setup(list: ModelProviderStatus[]) {
  const api = {
    listModelProviders: jest.fn().mockResolvedValue({ providers: list }),
    setAuthMode: jest.fn().mockResolvedValue({}),
    putProviderApiKey: jest.fn().mockResolvedValue({}),
    startProviderSubscription: jest.fn().mockResolvedValue({ authorizeUrl: 'https://auth/x' }),
    completeProviderSubscription: jest.fn().mockResolvedValue({}),
    disconnectProvider: jest.fn().mockResolvedValue(undefined),
  };
  render(
    <ModelProvidersSection api={api as never} onUnauthorized={jest.fn()} onChanged={jest.fn()} />,
  );
  return api;
}

const SUB = 'Use my Claude subscription';
const findSwitch = () => screen.findByRole('switch', { name: SUB });

describe('subscription unavailable', () => {
  it('renders nothing about subscriptions, also for a connected key row', async () => {
    const off = { subscriptionAvailable: false };
    setup(rows({ ...CONNECTED, ...off, hasSubscription: true }, off));
    await screen.findByText('Connected');
    expect(screen.queryByRole('button', { name: SUB })).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByText(/subscription/i)).toBeNull();
    expect(screen.queryAllByRole('button', { name: /^Add key/ })).toHaveLength(2);
  });
});

describe('connected with one credential', () => {
  it('offers the Subscription button next to a stored key', async () => {
    setup(rows(CONNECTED));
    expect(await screen.findByRole('button', { name: SUB })).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('offers the add-key form next to a subscription', async () => {
    setup(
      rows({ ...CONNECTED, authKind: 'subscription', hasApiKey: false, hasSubscription: true }),
    );
    await screen.findByText('Connected');
    expect(screen.getAllByRole('button', { name: /^Add key/ }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('keeps Reconnect when a subscription needs sign-in', async () => {
    setup(
      rows({ ...BOTH, authKind: 'subscription', status: 'needs_reauth', authMode: 'subscription' }),
    );
    expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: SUB })).toBeChecked();
  });
});

describe('AuthModeSwitch', () => {
  it.each([
    ['subscription', true],
    ['api_key', false],
  ] as const)('reflects authMode %s', async (authMode, checked) => {
    setup(rows({ ...BOTH, authMode }));
    expect(((await findSwitch()) as HTMLInputElement).checked).toBe(checked);
  });

  it('toggles with the keyboard and asks for the other mode', async () => {
    const api = setup(rows(BOTH));
    const toggle = await findSwitch();
    toggle.focus();
    expect(toggle).toHaveFocus();
    // A native checkbox is operated by Space; jsdom has no key-to-click step, so send the click.
    expect(toggle).toHaveAttribute('type', 'checkbox');
    expect(toggle).not.toHaveAttribute('tabindex', '-1');
    fireEvent.click(document.activeElement as Element);
    await waitFor(() => expect(api.setAuthMode).toHaveBeenCalledWith('anthropic', 'subscription'));
  });

  it('asks for api_key when the subscription is on', async () => {
    const api = setup(rows({ ...BOTH, authMode: 'subscription' }));
    fireEvent.click(await findSwitch());
    await waitFor(() => expect(api.setAuthMode).toHaveBeenCalledWith('anthropic', 'api_key'));
  });

  it('shows the error and stays on the previous mode when the switch fails', async () => {
    const api = setup(rows(BOTH));
    api.setAuthMode.mockRejectedValueOnce(new ApiError(502, 'unknown', 'bad_gateway'));
    fireEvent.click(await findSwitch());
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't reach the model service");
    expect(screen.getByRole('switch', { name: SUB })).not.toBeChecked();
  });

  it('is disabled while a change is running', async () => {
    const api = setup(rows(BOTH));
    api.setAuthMode.mockReturnValue(new Promise(() => undefined));
    const toggle = await findSwitch();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeDisabled());
  });

  it('does not say Claude for openai', async () => {
    setup(rows({}, BOTH));
    const toggle = await screen.findByRole('switch', { name: 'Use my ChatGPT subscription' });
    expect(toggle.closest('[id="openai-auth-mode"]')).not.toHaveTextContent(/claude/i);
  });

  it('has a stable id per provider that resolves from /settings#id', async () => {
    setup(rows(BOTH, BOTH));
    await findSwitch();
    for (const id of ['anthropic-auth-mode', 'openai-auth-mode']) {
      expect(document.querySelectorAll(`[id="${id}"]`)).toHaveLength(1);
      expect(resolveSettingsTarget(`#${id}`)).toEqual({ tab: 'account', row: id });
    }
  });
});
