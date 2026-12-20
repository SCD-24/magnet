import {
  SETTINGS_BASE,
  SETTINGS_ROWS,
  SETTINGS_TABS,
  settingsPageAt,
  type SettingsPageId,
  type SettingsTabId,
} from './settings/settingsRoutes';

export { SETTINGS_ROWS, SETTINGS_TABS, type SettingsTabId };

export const SETTINGS_PATH = SETTINGS_BASE;

const PENDING_KEY = 'magnet.pendingSettings';
const DEFAULT_TAB: SettingsTabId = 'account';

export interface SettingsTarget {
  page?: SettingsPageId;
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

function isTab(id: string): id is SettingsTabId {
  return SETTINGS_TABS.some((candidate) => candidate.id === id);
}

export function pageOfTarget(target: SettingsTarget): SettingsPageId {
  return target.page ?? target.tab;
}

function targetFor(page: SettingsPageId, row?: string): SettingsTarget {
  const base: SettingsTarget = isTab(page) ? { tab: page } : { tab: DEFAULT_TAB, page };
  return row === undefined ? base : { ...base, row };
}

export function resolveSettingsTarget(hash: string): SettingsTarget | undefined {
  const id = decode(hash.replace(/^#/, ''));
  if (isTab(id)) return targetFor(id);
  if (hasOwn(id)) return targetFor(SETTINGS_ROWS[id] as SettingsPageId, id);
  return targetFor(DEFAULT_TAB);
}

function resolveOnPage(page: SettingsPageId, hash: string): SettingsTarget {
  const id = decode(hash.replace(/^#/, ''));
  return targetFor(page, hasOwn(id) && SETTINGS_ROWS[id] === page ? id : undefined);
}

function readLocation(pathname: string, hash: string): SettingsTarget | undefined {
  if (pathname === SETTINGS_PATH) return resolveSettingsTarget(hash);
  const page = settingsPageAt(pathname);
  return page ? resolveOnPage(page.id, hash) : undefined;
}

function onSettingsPath(): boolean {
  return readLocation(window.location.pathname, '') !== undefined;
}

function hrefOf(target: SettingsTarget): string {
  const base = `${SETTINGS_BASE}/${pageOfTarget(target)}`;
  return target.row === undefined ? base : `${base}#${target.row}`;
}

export function readSettingsLink(): SettingsTarget | undefined {
  const here = readLocation(window.location.pathname, window.location.hash);
  if (here) return here;
  const pending = window.sessionStorage.getItem(PENDING_KEY);
  if (pending === null) return undefined;
  return parseSettingsHref(pending) ?? resolveSettingsTarget(pending);
}

export function rememberPendingSettings(): void {
  const target = readLocation(window.location.pathname, window.location.hash);
  if (target) window.sessionStorage.setItem(PENDING_KEY, hrefOf(target));
}

export function showSettingsLink(target: SettingsTarget): void {
  if (onSettingsPath()) return;
  window.history.replaceState(window.history.state, '', hrefOf(target));
}

export function forgetPendingSettings(): void {
  window.sessionStorage.removeItem(PENDING_KEY);
}

export function clearSettingsLink(): void {
  window.sessionStorage.removeItem(PENDING_KEY);
  if (onSettingsPath()) window.history.replaceState(window.history.state, '', '/');
}

const SETTINGS_HREF = new RegExp(
  `^${SETTINGS_PATH}(?:/(?<slug>[a-z-]+))?(?<hash>#[A-Za-z0-9_-]*)?$`,
);

export function parseSettingsHref(href: string): SettingsTarget | undefined {
  const match = SETTINGS_HREF.exec(href);
  if (!match) return undefined;
  const { slug, hash = '' } = match.groups ?? {};
  if (slug === undefined) return resolveSettingsTarget(hash);
  const page = settingsPageAt(`${SETTINGS_PATH}/${slug}`);
  return page ? resolveOnPage(page.id, hash) : undefined;
}
