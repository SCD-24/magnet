import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type ModelProviderStatus } from '../api';
import { ModelProvidersSection } from './ModelProvidersSection';

const BLANK = {
  connected: false,
  authKind: null,
  keyHint: null,
  status: null,
  connectedAt: null,
  hasApiKey: false,
  hasSubscription: false,
  authMode: null,
  subscriptionAvailable: true,
};

function rows(over: Partial<ModelProviderStatus> = {}): ModelProviderStatus[] {
  return [
    { ...BLANK, provider: 'anthropic', ...over },
    { ...BLANK, provider: 'openai', subscriptionAvailable: true },
    { ...BLANK, provider: 'openrouter', subscriptionAvailable: false },
    { ...BLANK, provider: 'gemini', subscriptionAvailable: false },
  ];
}

function setup(list = rows()) {
  const api = {
    listModelProviders: jest.fn().mockResolvedValue({ providers: list }),
    putProviderApiKey: jest.fn().mockResolvedValue({}),
    startProviderSubscription: jest.fn().mockResolvedValue({ authorizeUrl: 'https://auth/x' }),
    completeProviderSubscription: jest.fn().mockResolvedValue({}),
    disconnectProvider: jest.fn().mockResolvedValue(undefined),
  };
  const onChanged = jest.fn();
  const onUnauthorized = jest.fn();
  render(
    <ModelProvidersSection
      api={api as never}
      onUnauthorized={onUnauthorized}
      onChanged={onChanged}
    />,
  );
  return { api, onChanged, onUnauthorized };
}

/** Opens the Nth "Add key" entry and returns its input. */
async function openKey(index = 0): Promise<HTMLElement> {
  const buttons = await screen.findAllByRole('button', { name: /^Add key/ });
  fireEvent.click(buttons[index]);
  return screen.findByLabelText('API key');
}

const CONNECTED = {
  connected: true,
  authKind: 'api_key' as const,
  keyHint: '…abcd',
  status: 'active' as const,
};

describe('ModelProvidersSection', () => {
  it('lists one row per provider', async () => {
    setup();
    expect(await screen.findAllByRole('listitem')).toHaveLength(4);
    expect(screen.getByRole('heading', { name: 'OpenRouter' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Google Gemini' })).toBeInTheDocument();
  });

  it('connects Gemini with an API key only, never offering a subscription', async () => {
    const { api, onChanged } = setup(
      rows().map((r) => (r.provider === 'gemini' ? { ...r, subscriptionAvailable: true } : r)),
    );
    const heading = await screen.findByRole('heading', { name: 'Google Gemini' });
    const item = heading.closest('li') as HTMLElement;
    expect(item).toHaveClass('provider-gemini');
    expect(within(item).queryByRole('button', { name: /subscription/i })).toBeNull();
    expect(within(item).queryByLabelText('API key')).toBeNull();
    fireEvent.click(within(item).getByRole('button', { name: /^Add key/ }));
    const input = within(item).getByLabelText('API key');
    expect(input).toHaveAttribute('type', 'password');
    fireEvent.change(input, { target: { value: 'AIza-secret' } });
    fireEvent.click(within(item).getByRole('button', { name: 'Save key' }));
    await waitFor(() =>
      expect(api.putProviderApiKey).toHaveBeenCalledWith('gemini', 'AIza-secret'),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() => expect(input).not.toBeInTheDocument());
  });

  it('saves a key, closes the entry and refreshes', async () => {
    const { api, onChanged } = setup();
    const input = await openKey();
    fireEvent.change(input, { target: { value: 'sk-secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() =>
      expect(api.putProviderApiKey).toHaveBeenCalledWith('anthropic', 'sk-secret'),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() => expect(input).not.toBeInTheDocument());
    expect(await screen.findByText('Key saved.')).toBeInTheDocument();
  });

  it('starts a subscription in a new tab, then completes with the code', async () => {
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    const { api, onChanged } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Use my Claude subscription' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith('https://auth/x', '_blank', 'noopener'));
    fireEvent.change(await screen.findByLabelText('Paste the code'), {
      target: { value: ' c0de ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Finish connecting' }));
    await waitFor(() =>
      expect(api.completeProviderSubscription).toHaveBeenCalledWith('anthropic', 'c0de'),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    open.mockRestore();
  });

  it('shows the openai address label and the vendor note', async () => {
    jest.spyOn(window, 'open').mockReturnValue(null);
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Use my ChatGPT subscription' }));
    expect(await screen.findByLabelText('Paste the address you were sent to')).toBeInTheDocument();
    expect(screen.getAllByText(/may stop working/).length).toBeGreaterThan(0);
  });

  it('asks before disconnecting', async () => {
    const { api } = setup(rows(CONNECTED));
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    expect(screen.getByText('…abcd')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Disconnect/ }));
    expect(api.disconnectProvider).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Disconnect/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(api.disconnectProvider).toHaveBeenCalledWith('anthropic'));
  });

  it.each([
    ['invalid_api_key', 'That key was rejected. Check it and try again.'],
    ['unavailable', "Couldn't reach the model service. Try again."],
  ])('shows %s next to the field', async (reason, text) => {
    const { api } = setup();
    api.putProviderApiKey.mockRejectedValueOnce(new ApiError(400, 'validation', reason));
    const input = await openKey();
    fireEvent.change(input, { target: { value: 'bad' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveValue('bad');
  });

  it('shows link_expired when the sign-in link expired', async () => {
    jest.spyOn(window, 'open').mockReturnValue(null);
    const { api } = setup();
    api.completeProviderSubscription.mockRejectedValueOnce(
      new ApiError(409, 'conflict', 'link_expired'),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Use my Claude subscription' }));
    fireEvent.change(await screen.findByLabelText('Paste the code'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish connecting' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This sign-in link expired. Start again.',
    );
  });

  it('warns on needs_reauth and restarts the subscription flow', async () => {
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    const { api } = setup(rows({ ...CONNECTED, authKind: 'subscription', status: 'needs_reauth' }));
    expect(await screen.findByText(/Sign-in expired/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(api.startProviderSubscription).toHaveBeenCalledWith('anthropic'));
    await waitFor(() => expect(open).toHaveBeenCalled());
  });

  it('pre-opens the tab, then points it at the authorize url', async () => {
    const tab = { opener: 'x', close: jest.fn(), location: { href: '' } };
    const open = jest.spyOn(window, 'open').mockReturnValue(tab as never);
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Use my Claude subscription' }));
    expect(open).toHaveBeenCalledWith('', '_blank');
    await waitFor(() => expect(tab.location.href).toBe('https://auth/x'));
    expect(tab.opener).toBeNull();
    expect(await screen.findByLabelText('Paste the code')).toBeInTheDocument();
  });

  it('closes the tab and stays on the start step when start fails', async () => {
    const tab = { opener: 'x', close: jest.fn(), location: { href: '' } };
    jest.spyOn(window, 'open').mockReturnValue(tab as never);
    const { api } = setup();
    api.startProviderSubscription.mockRejectedValueOnce(
      new ApiError(502, 'unknown', 'bad_gateway'),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Use my Claude subscription' }));
    await waitFor(() => expect(tab.close).toHaveBeenCalled());
    expect(screen.queryByLabelText('Paste the code')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't reach the model service");
    expect(screen.getByRole('button', { name: 'Use my Claude subscription' })).toHaveAttribute(
      'aria-describedby',
      'anthropic-sub-error',
    );
  });

  it('returns to the start button when the link expired', async () => {
    jest.spyOn(window, 'open').mockReturnValue(null);
    const { api } = setup();
    api.completeProviderSubscription.mockRejectedValueOnce(
      new ApiError(409, 'conflict', 'link_expired'),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Use my Claude subscription' }));
    fireEvent.change(await screen.findByLabelText('Paste the code'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish connecting' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This sign-in link expired.');
    expect(screen.queryByLabelText('Paste the code')).toBeNull();
    expect(screen.getByRole('button', { name: 'Use my Claude subscription' })).toBeEnabled();
  });

  it('marks the code input invalid for code errors, not the key field', async () => {
    jest.spyOn(window, 'open').mockReturnValue(null);
    const { api } = setup();
    api.completeProviderSubscription.mockRejectedValueOnce(
      new ApiError(400, 'validation', 'invalid_code'),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Use my Claude subscription' }));
    const code = await screen.findByLabelText('Paste the code');
    fireEvent.change(code, { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finish connecting' }));
    await screen.findByRole('alert');
    expect(code).toHaveAttribute('aria-invalid', 'true');
    expect(code).toHaveAttribute('aria-describedby', 'anthropic-sub-error');
    fireEvent.click(screen.getAllByRole('button', { name: /^Add key/ })[0]);
    expect(await screen.findByLabelText('API key')).toHaveAttribute('aria-invalid', 'false');
  });

  it('offers Try again when the first load fails', async () => {
    const api = {
      listModelProviders: jest
        .fn()
        .mockRejectedValueOnce(new ApiError(500, 'unknown'))
        .mockResolvedValueOnce({ providers: rows() }),
    };
    render(
      <ModelProvidersSection api={api as never} onUnauthorized={jest.fn()} onChanged={jest.fn()} />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findAllByRole('listitem')).toHaveLength(4);
    expect(api.listModelProviders).toHaveBeenCalledTimes(2);
  });

  it('reports readiness from the rows after a change', async () => {
    const { api, onChanged } = setup();
    api.listModelProviders.mockResolvedValue({ providers: rows(CONNECTED) });
    const input = await openKey();
    fireEvent.change(input, { target: { value: 'k' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(true));
  });

  it('keeps stale rows and offers Try again when a later reload fails', async () => {
    const { api } = setup();
    const input = await openKey();
    api.listModelProviders.mockRejectedValueOnce(new ApiError(500, 'unknown'));
    fireEvent.change(input, { target: { value: 'k' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(4);
  });

  it('applies only the latest of overlapping reloads', async () => {
    const { api, onChanged } = setup();
    const input = await openKey();
    const pending: Array<(v: unknown) => void> = [];
    api.listModelProviders.mockImplementation(
      () => new Promise((resolve) => pending.push(resolve)),
    );
    for (const key of ['a', 'b']) {
      fireEvent.change(input, { target: { value: key } });
      fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
      await waitFor(() => expect(pending).toHaveLength(key === 'a' ? 1 : 2));
    }
    pending[1]({ providers: rows(CONNECTED) });
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith(true));
    pending[0]({ providers: rows() });
    await screen.findByText('Connected');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('returns focus to Disconnect after Cancel', async () => {
    setup(rows(CONNECTED));
    fireEvent.click(await screen.findByRole('button', { name: /^Disconnect/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: /^Disconnect/ })).toHaveFocus();
  });

  it('signs out when the session expired', async () => {
    const { api, onUnauthorized } = setup();
    api.putProviderApiKey.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    const input = await openKey();
    fireEvent.change(input, { target: { value: 'k' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});
