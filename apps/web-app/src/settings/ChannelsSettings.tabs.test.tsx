import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Agent } from '../api';
import { SETTINGS_ROWS, type SettingsTarget } from '../settingsLink';
import { ChannelsSettings } from './ChannelsSettings';
import { HIGHLIGHT_MS } from './useRowHighlight';

const AGENTS: Agent[] = [{ id: 'A1', handle: 'atlas', status: 'active' }];
const PREFS = { quietStartMin: null, quietEndMin: null, timezone: 'UTC', batchWindowSecs: 900 };

function makeApi() {
  return {
    listChannelIdentities: jest.fn().mockResolvedValue({ identities: [], nextPageToken: '' }),
    listModelProviders: jest.fn().mockResolvedValue({ providers: [] }),
    getNotificationPrefs: jest.fn().mockResolvedValue(PREFS),
    putNotificationPrefs: jest.fn(),
  };
}

function setup(target?: SettingsTarget) {
  return render(
    <ChannelsSettings
      api={makeApi() as never}
      agents={AGENTS}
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
    expect(screen.getByRole('heading', { name: 'Settings', level: 2 })).toBeInTheDocument();
    expect(selected()).toHaveTextContent('Account');
    expect(document.querySelector('[data-highlighted]')).toBeNull();
    await act(async () => undefined);
  });

  it('opens the target tab, scrolls to the row and highlights it briefly', async () => {
    const scrollIntoView = jest.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    setup({ tab: 'notifications', row: 'notifications-per-agent' });
    const row = document.getElementById('notifications-per-agent') as HTMLElement;
    expect(selected()).toHaveTextContent('Notifications');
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
    Object.entries(SETTINGS_ROWS).forEach(([row, tab]) => {
      expect(document.querySelectorAll(`[id="${row}"]`)).toHaveLength(1);
      const panel = document.getElementById(`settings-panel-${tab}`) as HTMLElement;
      expect(panel.querySelector(`[id="${row}"]`)).not.toBeNull();
    });
    await act(async () => undefined);
  });
});
