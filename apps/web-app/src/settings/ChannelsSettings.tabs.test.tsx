import { act, render, screen } from '@testing-library/react';
import { SETTINGS_ROWS, type SettingsTarget } from '../settingsLink';
import {
  AboutSettings,
  AccountSettings,
  AppearanceSettings,
  ChannelsSettings,
} from './ChannelsSettings';
import { HIGHLIGHT_MS } from './useRowHighlight';

const RETRIEVAL = {
  embedding: { embeddings: 'off', version: 0 },
  deploymentModel: null,
  effectiveModel: null,
  indexed: { memory: 0, history: 0, files: 0, skills: 0 },
  pending: 0,
  embedded: 0,
};

function makeApi() {
  return {
    getRetrieval: jest.fn().mockResolvedValue(RETRIEVAL),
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

const props = () => ({ api: makeApi() as never, stepUp: jest.fn(), onUnauthorized: jest.fn() });

function setup(target?: SettingsTarget) {
  return render(<ChannelsSettings {...props()} target={target} />);
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

const h1 = () => screen.getByRole('heading', { level: 1 });

describe('settings pages', () => {
  it('renders each page under one h1 with no tabs', async () => {
    const { unmount } = render(<AccountSettings {...props()} />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(h1()).toHaveTextContent('Account');
    expect(screen.queryByRole('tab')).toBeNull();
    expect(document.querySelector('[data-highlighted]')).toBeNull();
    await act(async () => undefined);
    unmount();
    const second = render(<AppearanceSettings />);
    expect(h1()).toHaveTextContent('Appearance');
    second.unmount();
    render(<AboutSettings />);
    expect(h1()).toHaveTextContent('About');
  });

  it('groups the Account page under three h2 headings, in order, below the one h1', async () => {
    render(<AccountSettings {...props()} />);
    await act(async () => undefined);
    const headings = screen.getAllByRole('heading', { level: 2, hidden: true });
    expect(headings.map((h) => h.textContent)).toEqual([
      'Models and search',
      'Secrets and access',
      'Defaults and channels',
    ]);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('gives the Account page the wide column, and Appearance and About the readable one', async () => {
    const column = () => h1().closest('.settings-view');
    const account = render(<AccountSettings {...props()} />);
    expect(column()).toHaveClass('settings-view-wide');
    await act(async () => undefined);
    account.unmount();
    const appearance = render(<AppearanceSettings />);
    expect(column()).not.toHaveClass('settings-view-wide');
    appearance.unmount();
    render(<AboutSettings />);
    expect(column()).not.toHaveClass('settings-view-wide');
  });

  it('highlights the web-search row on the Account page', async () => {
    const scrollIntoView = jest.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(<AccountSettings {...props()} row="web-search" />);
    await act(async () => undefined);
    const row = document.getElementById('web-search') as HTMLElement;
    expect(row).toHaveAttribute('data-highlighted');
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    await act(async () => undefined);
  });

  it('opens the target page, scrolls to the row and highlights it briefly', async () => {
    const scrollIntoView = jest.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    setup({ tab: 'appearance', row: 'appearance-theme' });
    const row = document.getElementById('appearance-theme') as HTMLElement;
    expect(h1()).toHaveTextContent('Appearance');
    expect(scrollIntoView.mock.contexts[0]).toBe(row);
    expect(row).toHaveAttribute('data-highlighted');
    act(() => {
      jest.advanceTimersByTime(HIGHLIGHT_MS);
    });
    expect(row).not.toHaveAttribute('data-highlighted');
    await act(async () => undefined);
  });

  it('defaults to Account and opens a page-only target without highlighting', async () => {
    const { unmount } = setup();
    expect(h1()).toHaveTextContent('Account');
    await act(async () => undefined);
    unmount();
    setup({ tab: 'about' });
    expect(h1()).toHaveTextContent('About');
    expect(document.querySelector('[data-highlighted]')).toBeNull();
    expect(screen.queryByLabelText('Time zone')).not.toBeInTheDocument();
    await act(async () => undefined);
  });
});

describe('settings row registry contract', () => {
  it('mounts every registered row exactly once on its page', async () => {
    const pages = {
      account: AccountSettings,
      appearance: AppearanceSettings,
      about: AboutSettings,
    };
    for (const [tab, Page] of Object.entries(pages)) {
      const { unmount } = render(<Page {...props()} />);
      await act(async () => undefined);
      Object.entries(SETTINGS_ROWS)
        .filter(([, t]) => t === tab)
        .forEach(([row]) => expect(document.querySelectorAll(`[id="${row}"]`)).toHaveLength(1));
      unmount();
    }
  });
});
