import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError, type ModelProviderStatus, type WebSearchStatus } from '../api';
import { ModelProvidersSection } from './ModelProvidersSection';

const BLANK: Omit<ModelProviderStatus, 'provider'> = {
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
const PROVIDERS: ModelProviderStatus[] = [
  { ...BLANK, provider: 'anthropic' },
  { ...BLANK, provider: 'openai' },
  { ...BLANK, provider: 'openrouter' },
];
const OFF: WebSearchStatus = { available: true, connected: false, keyHint: null };
const ON: WebSearchStatus = { available: true, connected: true, keyHint: '…wxyz' };

function setup(webSearch?: WebSearchStatus) {
  const api = {
    listModelProviders: jest.fn().mockResolvedValue({
      providers: PROVIDERS,
      ...(webSearch ? { webSearch } : {}),
    }),
    putProviderApiKey: jest.fn().mockResolvedValue({}),
    disconnectProvider: jest.fn().mockResolvedValue(undefined),
  };
  const onChanged = jest.fn();
  render(
    <ModelProvidersSection api={api as never} onUnauthorized={jest.fn()} onChanged={onChanged} />,
  );
  return { api, onChanged };
}

const section = (): HTMLElement => screen.getByRole('region', { name: 'Web search' });
const saveButton = (name = 'Save key'): HTMLElement =>
  within(section()).getByRole('button', { name });
const removeButton = (): HTMLElement =>
  within(section()).getByRole('button', { name: 'Remove web search key' });
const keyInput = (label = 'Brave Search API key'): HTMLElement => screen.getByLabelText(label);
const webStatus = (): HTMLElement => within(section()).getByRole('status');

describe('web search row', () => {
  it('is hidden when the deployment has no search provider', async () => {
    setup({ available: false, connected: false, keyHint: null });
    await screen.findAllByRole('listitem');
    expect(screen.queryByRole('heading', { name: 'Web search' })).not.toBeInTheDocument();
  });

  it('is hidden when the server does not report web search', async () => {
    setup();
    await screen.findAllByRole('listitem');
    expect(screen.queryByLabelText('Brave Search API key')).not.toBeInTheDocument();
  });

  it('shows Off with the help copy, a masked key field and a link to get a key', async () => {
    setup(OFF);
    const input = await screen.findByLabelText('Brave Search API key');
    expect(input).toHaveAttribute('type', 'password');
    expect(within(section()).getByText('Off.')).toBeInTheDocument();
    const help = within(section()).getByText('Add a key to let agents search the web.');
    expect(help).toHaveClass('settings-help');
    expect(help.parentElement).toHaveTextContent('Off. Add a key to let agents search the web.');
    expect(within(section()).queryByText('Status:')).not.toBeInTheDocument();
    const link = screen.getByRole('link', { name: /Get a key/ });
    expect(link).toHaveAttribute('href', 'https://brave.com/search/api/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument();
  });

  it('saves the key under web-search, clears the input and shows On', async () => {
    const { api, onChanged } = setup(OFF);
    const input = await screen.findByLabelText('Brave Search API key');
    expect(saveButton()).toBeDisabled();
    api.listModelProviders.mockResolvedValue({ providers: PROVIDERS, webSearch: ON });
    fireEvent.change(input, { target: { value: 'BSA-secret' } });
    fireEvent.click(saveButton());
    await waitFor(() =>
      expect(api.putProviderApiKey).toHaveBeenCalledWith('web-search', 'BSA-secret'),
    );
    expect(await screen.findByText('On')).toBeInTheDocument();
    expect(screen.getByText('…wxyz')).toBeInTheDocument();
    await waitFor(() => expect(keyInput('New Brave Search API key')).toHaveValue(''));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('announces saved and removed in its own status, not the model providers one', async () => {
    const { api } = setup(OFF);
    fireEvent.change(await screen.findByLabelText('Brave Search API key'), {
      target: { value: 'k' },
    });
    api.listModelProviders.mockResolvedValue({ providers: PROVIDERS, webSearch: ON });
    fireEvent.click(saveButton());
    await waitFor(() => expect(webStatus()).toHaveTextContent('Web search key saved.'));
    expect(webStatus()).toHaveAttribute('aria-live', 'polite');
    expect(webStatus()).toHaveClass('settings-status');
    const providers = screen.getByRole('region', { name: 'Model providers' });
    expect(within(providers).getByRole('status')).toBeEmptyDOMElement();
    api.listModelProviders.mockResolvedValue({ providers: PROVIDERS, webSearch: OFF });
    fireEvent.click(removeButton());
    fireEvent.click(within(section()).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(webStatus()).toHaveTextContent('Web search key removed.'));
    expect(within(providers).getByRole('status')).toBeEmptyDOMElement();
  });

  it('clears the saved message once Remove opens the confirmation', async () => {
    const { api } = setup(OFF);
    fireEvent.change(await screen.findByLabelText('Brave Search API key'), {
      target: { value: 'k' },
    });
    api.listModelProviders.mockResolvedValue({ providers: PROVIDERS, webSearch: ON });
    fireEvent.click(saveButton());
    await waitFor(() => expect(webStatus()).toHaveTextContent('Web search key saved.'));
    fireEvent.click(removeButton());
    expect(webStatus()).not.toHaveTextContent('Web search key saved.');
  });

  it('moves focus to the key field after a save', async () => {
    const { api } = setup(OFF);
    api.listModelProviders.mockResolvedValue({ providers: PROVIDERS, webSearch: ON });
    fireEvent.change(await screen.findByLabelText('Brave Search API key'), {
      target: { value: 'k' },
    });
    saveButton().focus();
    fireEvent.click(saveButton());
    await waitFor(() => expect(keyInput('New Brave Search API key')).toHaveFocus());
  });

  it('keeps the typed key and does not disable the focused Save while saving', async () => {
    const { api } = setup(OFF);
    let finish: (value: unknown) => void = () => undefined;
    api.putProviderApiKey.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    fireEvent.change(await screen.findByLabelText('Brave Search API key'), {
      target: { value: 'BSA-secret' },
    });
    saveButton().focus();
    fireEvent.click(saveButton());
    await waitFor(() => expect(saveButton()).toHaveAttribute('aria-disabled', 'true'));
    expect(saveButton()).not.toBeDisabled();
    expect(saveButton()).toHaveFocus();
    expect(keyInput()).toHaveValue('BSA-secret');
    fireEvent.click(saveButton());
    expect(api.putProviderApiKey).toHaveBeenCalledTimes(1);
    api.listModelProviders.mockResolvedValue({ providers: PROVIDERS, webSearch: ON });
    finish({});
    await waitFor(() => expect(keyInput('New Brave Search API key')).toHaveValue(''));
  });

  it('shows Replace key and a New key label when On, with Remove in the same actions row', async () => {
    setup(ON);
    expect(await screen.findByText('On')).toBeInTheDocument();
    expect(screen.queryByText('Add a key to let agents search the web.')).toBeNull();
    expect(keyInput('New Brave Search API key')).toBeInTheDocument();
    expect(saveButton('Replace key')).toBeDisabled();
    expect(within(section()).queryByRole('button', { name: 'Save key' })).toBeNull();
    expect(saveButton('Replace key').parentElement).toBe(removeButton().parentElement);
    expect(saveButton('Replace key').parentElement).toHaveClass('settings-actions');
  });

  it('asks before removing, with focus on Cancel', async () => {
    const { api } = setup(ON);
    expect(await screen.findByText('On')).toBeInTheDocument();
    fireEvent.click(removeButton());
    expect(api.disconnectProvider).not.toHaveBeenCalled();
    const group = screen.getByRole('group', { name: 'Confirm removing the web search key' });
    expect(within(group).getByText('Remove web search key?')).toBeInTheDocument();
    expect(within(group).getByRole('button', { name: 'Cancel' })).toHaveFocus();
  });

  it('returns focus to Remove after Cancel and removes nothing', async () => {
    const { api } = setup(ON);
    expect(await screen.findByText('On')).toBeInTheDocument();
    fireEvent.click(removeButton());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(removeButton()).toHaveFocus();
    expect(screen.queryByText('Remove web search key?')).not.toBeInTheDocument();
    expect(api.disconnectProvider).not.toHaveBeenCalled();
  });

  it('removes the key once confirmed and focuses the key field', async () => {
    const { api } = setup(ON);
    expect(await screen.findByText('On')).toBeInTheDocument();
    api.listModelProviders.mockResolvedValue({ providers: PROVIDERS, webSearch: OFF });
    fireEvent.click(removeButton());
    fireEvent.click(within(section()).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.disconnectProvider).toHaveBeenCalledWith('web-search'));
    expect(await screen.findByText('Off.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument();
    expect(keyInput()).toHaveFocus();
  });

  it('closes the question and refocuses Remove when removing fails', async () => {
    const { api } = setup(ON);
    expect(await screen.findByText('On')).toBeInTheDocument();
    api.disconnectProvider.mockRejectedValueOnce(new ApiError(500, 'unknown', 'internal'));
    fireEvent.click(removeButton());
    fireEvent.click(within(section()).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(removeButton()).toHaveFocus());
    expect(screen.queryByText('Remove web search key?')).not.toBeInTheDocument();
  });

  it('links a rejected key to the field, keeps it and returns focus to the field', async () => {
    const { api } = setup(OFF);
    api.putProviderApiKey.mockRejectedValueOnce(new ApiError(400, 'unknown', 'invalid_api_key'));
    const input = await screen.findByLabelText('Brave Search API key');
    fireEvent.change(input, { target: { value: 'bad' } });
    saveButton().focus();
    fireEvent.click(saveButton());
    const alert = await within(section()).findByRole('alert');
    expect(alert).toHaveTextContent('That key was rejected');
    expect(alert).toHaveAttribute('id', 'web-search-key-error');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', 'web-search-key-error');
    expect(input).toHaveValue('bad');
    await waitFor(() => expect(input).toHaveFocus());
  });
});
