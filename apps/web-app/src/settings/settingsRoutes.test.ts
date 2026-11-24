import { SETTINGS_PAGES, SETTINGS_ROWS, legacyRedirect, settingsPageAt } from './settingsRoutes';

describe('legacyRedirect', () => {
  it.each([
    ['/system', 'agent-guidance'],
    ['/computer', 'shared-computer'],
    ['/admin', 'people'],
    ['/agents', 'agents'],
    ['/skills', 'skills'],
    ['/tools', 'tools'],
    ['/connections', 'connections'],
    ['/brain', 'lessons'],
  ])('sends %s to %s', (from, page) => {
    expect(legacyRedirect(from, '')).toBe(`/settings/${page}`);
    // The caller keeps the query string and hash it already has.
    expect(legacyRedirect(from, '#x')).toBe(`/settings/${page}`);
  });

  it('sends /settings hashes to the page holding the tab or row', () => {
    expect(legacyRedirect('/settings', '')).toBe('/settings/account');
    expect(legacyRedirect('/settings', '#about')).toBe('/settings/about');
    expect(legacyRedirect('/settings', '#appearance-theme')).toBe('/settings/appearance');
    expect(legacyRedirect('/settings', '#web-search')).toBe('/settings/account');
    expect(legacyRedirect('/settings', '#agent-budget')).toBe('/settings/account');
    expect(legacyRedirect('/settings', '#nope')).toBe('/settings/account');
    expect(legacyRedirect('/settings', '#toString')).toBe('/settings/account');
  });

  it('registers the agent budget row on the Account page', () => {
    expect(SETTINGS_ROWS['agent-budget']).toBe('account');
  });

  it('returns undefined for non-legacy paths', () => {
    expect(legacyRedirect('/', '')).toBeUndefined();
    expect(legacyRedirect('/settings/agents', '')).toBeUndefined();
    expect(legacyRedirect('/other', '#about')).toBeUndefined();
  });
});

describe('settingsPageAt', () => {
  it('finds every page by its path', () => {
    SETTINGS_PAGES.forEach((page) => expect(settingsPageAt(page.path)).toBe(page));
    expect(settingsPageAt('/settings/agents/')?.id).toBe('agents');
  });

  it('puts About in its own group', () => {
    expect(settingsPageAt('/settings/about')?.group).toBe('about');
    expect(SETTINGS_PAGES.filter((page) => page.group === 'about').map((page) => page.id)).toEqual([
      'about',
    ]);
  });

  it('returns undefined otherwise', () => {
    expect(settingsPageAt('/settings')).toBeUndefined();
    expect(settingsPageAt('/settings/nope')).toBeUndefined();
  });
});
