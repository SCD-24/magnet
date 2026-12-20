export const SETTINGS_BASE = '/settings';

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

export type SettingsTabId = 'account' | 'appearance' | 'about';

export const SETTINGS_TABS: ReadonlyArray<{ id: SettingsTabId; label: string }> = [
  { id: 'account', label: 'Account' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'about', label: 'About' },
];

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

export type SettingsGroup = 'personal' | 'agent' | 'workspace' | 'admin' | 'about';

export interface SettingsRoute {
  id: SettingsPageId;
  path: string;
  label: string;
  group: SettingsGroup;
}

function route(id: SettingsPageId, label: string, group: SettingsGroup): SettingsRoute {
  return { id, path: `${SETTINGS_BASE}/${id}`, label, group };
}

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

export function legacyRedirect(pathname: string, hash: string): string | undefined {
  const clean = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
  if (clean === SETTINGS_BASE) return pathOf(pageForHash(hash));
  const page = Object.prototype.hasOwnProperty.call(LEGACY_PATHS, clean)
    ? LEGACY_PATHS[clean]
    : undefined;
  return page ? pathOf(page) : undefined;
}
