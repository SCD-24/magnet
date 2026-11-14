/** Identifier of a tab in the account Settings modal. */
export type SettingsTabId = 'account' | 'appearance' | 'about';

/** Ordered tabs of the Settings modal. */
export const SETTINGS_TABS: ReadonlyArray<{ id: SettingsTabId; label: string }> = [
  { id: 'account', label: 'Account' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'about', label: 'About' },
];

/** Stable row ids (section element ids) mapped to the tab that holds them. */
export const SETTINGS_ROWS: Record<string, SettingsTabId> = {
  'model-providers': 'account',
  'anthropic-auth-mode': 'account',
  'openai-auth-mode': 'account',
  'web-search': 'account',
  decisions: 'account',
  'link-channel': 'account',
  'linked-channels': 'account',
  'appearance-theme': 'appearance',
  'about-app': 'about',
  'about-update': 'about',
};

/** Path that carries a settings deep link. */
export const SETTINGS_PATH = '/settings';

const PENDING_KEY = 'magnet.pendingSettings';
const DEFAULT_TAB: SettingsTabId = 'account';

/** Where a settings deep link points: a tab, optionally a row within it. */
export interface SettingsTarget {
  tab: SettingsTabId;
  row?: string;
}

function decode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return '';
  }
}

function hasOwn(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(SETTINGS_ROWS, id);
}

/**
 * Resolves a URL hash to a settings target.
 * @param hash - location hash, with or without the leading `#`.
 * @returns the tab (and row) to open; unknown or empty ids fall back to the Account tab.
 */
export function resolveSettingsTarget(hash: string): SettingsTarget | undefined {
  const id = decode(hash.replace(/^#/, ''));
  const tab = SETTINGS_TABS.find((candidate) => candidate.id === id);
  if (tab) return { tab: tab.id };
  if (hasOwn(id)) return { tab: SETTINGS_ROWS[id] as SettingsTabId, row: id };
  return { tab: DEFAULT_TAB };
}

function onSettingsPath(): boolean {
  return window.location.pathname === SETTINGS_PATH;
}

/**
 * Reads the settings deep link from the URL, or from the value kept across sign-in.
 * @returns the target, or undefined when there is no settings link.
 */
export function readSettingsLink(): SettingsTarget | undefined {
  if (onSettingsPath()) return resolveSettingsTarget(window.location.hash);
  const pending = window.sessionStorage.getItem(PENDING_KEY);
  return pending === null ? undefined : resolveSettingsTarget(pending);
}

/** Saves the hash id of a `/settings#id` link so it survives the sign-in redirect. */
export function rememberPendingSettings(): void {
  if (!onSettingsPath()) return;
  const id = decode(window.location.hash.replace(/^#/, ''));
  const known = SETTINGS_TABS.some((tab) => tab.id === id) || hasOwn(id);
  window.sessionStorage.setItem(PENDING_KEY, known ? id : '');
}

/**
 * Puts the deep link back in the address bar after a sign-in redirect returned to `/`.
 * @param target - the target being shown.
 */
export function showSettingsLink(target: SettingsTarget): void {
  if (onSettingsPath()) return;
  const url = `${SETTINGS_PATH}#${target.row ?? target.tab}`;
  window.history.replaceState(window.history.state, '', url);
}

/** Drops the value kept across sign-in, leaving the URL untouched. */
export function forgetPendingSettings(): void {
  window.sessionStorage.removeItem(PENDING_KEY);
}

/** Forgets the settings link: clears the stored value and returns `/settings` to `/`. */
export function clearSettingsLink(): void {
  window.sessionStorage.removeItem(PENDING_KEY);
  if (onSettingsPath()) window.history.replaceState(window.history.state, '', '/');
}

const SETTINGS_HREF = new RegExp(`^${SETTINGS_PATH}(#[A-Za-z0-9_-]*)?$`);

/**
 * Reads an in-app settings link such as `/settings#web-search`.
 * @param href - a link target, as written in a chat reply.
 * @returns the target it opens, or undefined when it is not exactly a `/settings` link.
 */
export function parseSettingsHref(href: string): SettingsTarget | undefined {
  const match = SETTINGS_HREF.exec(href);
  return match ? resolveSettingsTarget(match[1] ?? '') : undefined;
}
