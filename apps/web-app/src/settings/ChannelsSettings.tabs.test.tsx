import { act, fireEvent, render, screen } from '@testing-library/react';
import { SETTINGS_ROWS, type SettingsTarget } from '../settingsLink';
import { ChannelsSettings } from './ChannelsSettings';
import { HIGHLIGHT_MS } from './useRowHighlight';

function makeApi() {
  return {
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    listModelProviders: jest.fn().mockResolvedValue({
      // Rows with both credentials mount the auth-mode switch rows the registry lists.
      providers: ['anthropic', 'openai'].map((provider) => ({
        provider,
        connected: true,
        authKind: 'api_key',
        keyHint: null,
        status: 'active',
        connectedAt: null,
        subscriptionAvailable: true,
        hasApiKey: true,
        hasSubscription: true,
        authMode: 'api_key',
      })),
      webSearch: { available: true, connected: false, keyHint: null },
    }),
  };
}

function setup(target?: SettingsTarget) {
  return render(
    <ChannelsSettings
      api={makeApi() as never}
      stepUp={jest.fn()}
      onUnauthorized={jest.fn()}
      target={target}
    />,
  );
}

const selected = () => screen.getByRole('tab', { selected: true });

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

describe('ChannelsSettings tabs', () => {
  it('defaults to the Account tab with nothing highlighted', async () => {
    setup();
    // The "Settings" title lives in the modal header, not in the page body.
    expect(screen.queryByRole('heading', { name: 'Settings', level: 2 })).toBeNull();
    expect(selected()).toHaveTextContent('Account');
    expect(document.querySelector('[data-highlighted]')).toBeNull();
    await act(async () => undefined);
  });

  it('opens the target tab, scrolls to the row and highlights it briefly', async () => {
    const scrollIntoView = jest.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    setup({ tab: 'appearance', row: 'appearance-theme' });
    const row = document.getElementById('appearance-theme') as HTMLElement;
    expect(selected()).toHaveTextContent('Appearance');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    expect(scrollIntoView.mock.contexts[0]).toBe(row);
    expect(row).toHaveAttribute('data-highlighted');
    act(() => {
      jest.advanceTimersByTime(HIGHLIGHT_MS);
    });
    expect(row).not.toHaveAttribute('data-highlighted');
    await act(async () => undefined);
  });

  it('opens a tab-only target without highlighting', async () => {
    setup({ tab: 'about' });
    expect(selected()).toHaveTextContent('About');
    expect(document.querySelector('[data-highlighted]')).toBeNull();
    await act(async () => undefined);
  });

  it('offers only Account, Appearance and About, with no notification controls', async () => {
    setup();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      'Account',
      'Appearance',
      'About',
    ]);
    expect(screen.queryByRole('tab', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Time zone')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save notification settings' })).toBeNull();
    await act(async () => undefined);
  });

  it('switches tabs on click', async () => {
    setup();
    fireEvent.click(screen.getByRole('tab', { name: 'Appearance' }));
    expect(selected()).toHaveTextContent('Appearance');
    await act(async () => undefined);
  });
});

describe('settings row registry contract', () => {
  it('mounts every registered row exactly once inside its tab panel', async () => {
    setup();
    // The Web search row appears once the providers load and report search as available.
    await act(async () => undefined);
    Object.entries(SETTINGS_ROWS).forEach(([row, tab]) => {
      expect(document.querySelectorAll(`[id="${row}"]`)).toHaveLength(1);
      const panel = document.getElementById(`settings-panel-${tab}`) as HTMLElement;
      expect(panel.querySelector(`[id="${row}"]`)).not.toBeNull();
    });
    await act(async () => undefined);
  });
});
