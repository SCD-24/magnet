/** Base path of the settings area. */
export const SETTINGS_BASE = '/settings';

/** Identifier of a settings page. */
export type SettingsPageId =
  | 'account'
  | 'appearance'
  | 'agents'
  | 'usage'
  | 'skills'
  | 'tools'
  | 'connections'
  | 'lessons'
  | 'development'
  | 'shared-computer'
  | 'agent-guidance'
  | 'people'
  | 'license'
  | 'about';

/** Identifier of a personal settings page that used to be a Settings modal tab. */
export type SettingsTabId = 'account' | 'appearance' | 'about';

/** Ordered personal pages that used to be the Settings modal tabs. */
export const SETTINGS_TABS: ReadonlyArray<{ id: SettingsTabId; label: string }> = [
  { id: 'account', label: 'Account' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'about', label: 'About' },
];

/** Stable row ids (section element ids) mapped to the settings page that holds them. */
export const SETTINGS_ROWS: Record<string, SettingsPageId> = {
  'model-providers': 'account',
  'anthropic-auth-mode': 'account',
  'openai-auth-mode': 'account',
  'web-search': 'account',
  decisions: 'account',
  'search-memory': 'account',
  'agent-budget': 'account',
  'link-channel': 'account',
  'linked-channels': 'account',
  'appearance-theme': 'appearance',
  'about-app': 'about',
  'about-update': 'about',
};

/** Sidebar group a settings page belongs to. */
export type SettingsGroup = 'personal' | 'agent' | 'workspace' | 'admin' | 'about';

/** One settings page: id, URL path, sidebar label and group. */
export interface SettingsRoute {
  id: SettingsPageId;
  path: string;
  label: string;
  group: SettingsGroup;
}

function route(id: SettingsPageId, label: string, group: SettingsGroup): SettingsRoute {
  return { id, path: `${SETTINGS_BASE}/${id}`, label, group };
}

/** Ordered settings pages, as shown in the grouped sidebar. */
export const SETTINGS_PAGES: ReadonlyArray<SettingsRoute> = [
  route('account', 'Account', 'personal'),
  route('appearance', 'Appearance', 'personal'),
  route('about', 'About', 'about'),
  route('agents', 'Agents', 'agent'),
  route('usage', 'Usage', 'agent'),
  route('skills', 'Skills', 'agent'),
  route('tools', 'Tools', 'agent'),
  route('connections', 'Connections', 'agent'),
  route('lessons', 'Lessons', 'agent'),
  route('development', 'Development', 'agent'),
  route('shared-computer', 'Shared computer', 'workspace'),
  route('agent-guidance', 'Agent guidance', 'workspace'),
  route('people', 'People', 'admin'),
  route('license', 'License', 'admin'),
];

const LEGACY_PATHS: Record<string, SettingsPageId> = {
  '/system': 'agent-guidance',
  '/computer': 'shared-computer',
  '/admin': 'people',
  '/agents': 'agents',
  '/skills': 'skills',
  '/tools': 'tools',
  '/connections': 'connections',
  '/brain': 'lessons',
};

function pathOf(id: SettingsPageId): string {
  return `${SETTINGS_BASE}/${id}`;
}

/**
 * Finds the settings page a pathname shows.
 * @param pathname - location pathname; a trailing slash is ignored.
 * @returns the page, or undefined when the path is not `/settings/<page>`.
 */
export function settingsPageAt(pathname: string): SettingsRoute | undefined {
  const clean = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
  return SETTINGS_PAGES.find((page) => page.path === clean);
}

function decode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return '';
  }
}

function pageForHash(hash: string): SettingsPageId {
  const id = decode(hash.replace(/^#/, ''));
  if (SETTINGS_TABS.some((tab) => tab.id === id)) return id as SettingsPageId;
  const known = Object.prototype.hasOwnProperty.call(SETTINGS_ROWS, id);
  return known ? (SETTINGS_ROWS[id] as SettingsPageId) : 'account';
}

/**
 * Maps an old URL to its place in the settings area. The caller keeps any query string and,
 * for the former `/system` style paths, the hash.
 * @param pathname - location pathname.
 * @param hash - location hash, with or without `#`.
 * @returns the new path, or undefined when the pathname is not a legacy one.
 */
export function legacyRedirect(pathname: string, hash: string): string | undefined {
  const clean = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
  if (clean === SETTINGS_BASE) return pathOf(pageForHash(hash));
  const page = Object.prototype.hasOwnProperty.call(LEGACY_PATHS, clean)
    ? LEGACY_PATHS[clean]
    : undefined;
  return page ? pathOf(page) : undefined;
}
