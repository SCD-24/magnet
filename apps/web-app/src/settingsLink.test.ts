import {
  SETTINGS_ROWS,
  SETTINGS_TABS,
  clearSettingsLink,
  showSettingsLink,
  parseSettingsHref,
  readSettingsLink,
  rememberPendingSettings,
  resolveSettingsTarget,
} from './settingsLink';

afterEach(() => {
  window.history.replaceState({}, '', '/');
  window.sessionStorage.clear();
});

describe('resolveSettingsTarget', () => {
  it('resolves a tab hash', () => {
    expect(resolveSettingsTarget('#about')).toEqual({ tab: 'about' });
  });

  it('resolves a row hash to its tab and row', () => {
    expect(resolveSettingsTarget('#appearance-theme')).toEqual({
      tab: 'appearance',
      row: 'appearance-theme',
    });
  });

  it('falls back to Account for the removed notifications ids', () => {
    expect(resolveSettingsTarget('#notifications')).toEqual({ tab: 'account' });
    expect(resolveSettingsTarget('#notifications-per-agent')).toEqual({ tab: 'account' });
  });

  it('falls back to Account for unknown, empty and malformed hashes', () => {
    expect(resolveSettingsTarget('#nope')).toEqual({ tab: 'account' });
    expect(resolveSettingsTarget('')).toEqual({ tab: 'account' });
    expect(resolveSettingsTarget('#')).toEqual({ tab: 'account' });
    expect(resolveSettingsTarget('#%E0%A4%A')).toEqual({ tab: 'account' });
    expect(resolveSettingsTarget('#toString')).toEqual({ tab: 'account' });
  });

  it('decodes percent-encoded ids', () => {
    expect(resolveSettingsTarget('#about%2Dapp')).toEqual({ tab: 'about', row: 'about-app' });
  });
});

describe('readSettingsLink', () => {
  it('reads the hash on /settings', () => {
    window.history.replaceState({}, '', '/settings#about-app');
    expect(readSettingsLink()).toEqual({ tab: 'about', row: 'about-app' });
  });

  it('opens Account for /settings with no hash', () => {
    window.history.replaceState({}, '', '/settings');
    expect(readSettingsLink()).toEqual({ tab: 'account' });
  });

  it('ignores the hash on other paths and nothing stored', () => {
    window.history.replaceState({}, '', '/#about-app');
    expect(readSettingsLink()).toBeUndefined();
  });

  it('restores a remembered target on another path', () => {
    window.history.replaceState({}, '', '/settings#appearance-theme');
    rememberPendingSettings();
    window.history.replaceState({}, '', '/');
    expect(readSettingsLink()).toEqual({ tab: 'appearance', row: 'appearance-theme' });
  });

  it('stores nothing off /settings and nothing for unknown ids', () => {
    window.history.replaceState({}, '', '/#about-app');
    rememberPendingSettings();
    expect(window.sessionStorage.length).toBe(0);
    window.history.replaceState({}, '', '/settings#bogus');
    rememberPendingSettings();
    window.history.replaceState({}, '', '/');
    expect(readSettingsLink()).toEqual({ tab: 'account' });
  });
});

describe('clearSettingsLink', () => {
  it('removes storage and resets /settings to /', () => {
    window.history.replaceState({}, '', '/settings#about-app');
    rememberPendingSettings();
    clearSettingsLink();
    expect(window.location.pathname).toBe('/');
    expect(window.location.hash).toBe('');
    expect(window.sessionStorage.length).toBe(0);
  });

  it('leaves other paths alone', () => {
    window.history.replaceState({}, '', '/?keep=1');
    clearSettingsLink();
    expect(window.location.search).toBe('?keep=1');
  });
});

describe('registry', () => {
  it('maps every row to a known tab', () => {
    const ids = SETTINGS_TABS.map((tab) => tab.id);
    Object.values(SETTINGS_ROWS).forEach((tab) => expect(ids).toContain(tab));
  });
});

describe('parseSettingsHref', () => {
  it('reads /settings links and their row or tab', () => {
    expect(parseSettingsHref('/settings#web-search')).toEqual({
      tab: 'account',
      row: 'web-search',
    });
    expect(parseSettingsHref('/settings#about')).toEqual({ tab: 'about' });
    expect(parseSettingsHref('/settings')).toEqual({ tab: 'account' });
  });

  it.each([
    '/settings/x',
    '/settings/agents/extra',
    '/settings?a=1',
    'https://x.test/settings#web-search',
    '//evil/settings',
    '/relative',
  ])('ignores %s', (href) => expect(parseSettingsHref(href)).toBeUndefined());
});

describe('page hrefs', () => {
  it.each(Object.entries(SETTINGS_ROWS))('opens row %s from both href forms', (row, page) => {
    const isTab = SETTINGS_TABS.some((t) => t.id === page);
    const base = isTab ? { tab: page } : { tab: 'account', page };
    expect(parseSettingsHref(`/settings#${row}`)).toEqual({ ...base, row });
    expect(parseSettingsHref(`/settings/${page}#${row}`)).toEqual({ ...base, row });
    expect(parseSettingsHref(`/settings/${page}`)).toEqual(base);
  });

  it('keeps the page but drops a row that belongs elsewhere', () => {
    expect(parseSettingsHref('/settings/agents#web-search')).toEqual({
      tab: 'account',
      page: 'agents',
    });
  });

  it('reads the new path from the address bar', () => {
    window.history.replaceState({}, '', '/settings/appearance#appearance-theme');
    expect(readSettingsLink()).toEqual({ tab: 'appearance', row: 'appearance-theme' });
  });

  it('writes the new form back and remembers it across sign-in', () => {
    showSettingsLink({ tab: 'account', page: 'agents' });
    expect(window.location.pathname).toBe('/settings/agents');
    rememberPendingSettings();
    window.history.replaceState({}, '', '/');
    expect(readSettingsLink()).toEqual({ tab: 'account', page: 'agents' });
    expect(window.sessionStorage.getItem('magnet.pendingSettings')).toBe('/settings/agents');
  });
});
