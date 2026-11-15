import type { MouseEvent, ReactNode } from 'react';
import { SETTINGS_PAGES, type SettingsPageId, type SettingsRoute } from './settingsRoutes';

/** Props of {@link SettingsShell}. */
export interface SettingsShellProps {
  /** Ids of the pages the viewer may open. */
  pages: ReadonlyArray<SettingsPageId>;
  /** The page currently open. */
  current: SettingsPageId;
  /** Called with the target page when a sidebar item is activated. */
  onNavigate: (page: SettingsPageId) => void;
  /** Called when the back-to-chat link is activated. */
  onChat: () => void;
  /** The open page. */
  children: ReactNode;
}

const GROUPS: ReadonlyArray<{ label: string; match: (page: SettingsRoute) => boolean }> = [
  { label: 'You', match: (p) => p.group === 'personal' && p.id !== 'about' },
  { label: 'Agents', match: (p) => p.group === 'agent' },
  { label: 'Workspace', match: (p) => p.group === 'workspace' },
  { label: 'Admin', match: (p) => p.group === 'admin' },
  { label: 'About', match: (p) => p.id === 'about' },
];

function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function intercept(event: MouseEvent, action: () => void): void {
  if (!isPlainClick(event)) return;
  event.preventDefault();
  action();
}

function NavGroup(props: {
  label: string;
  items: ReadonlyArray<SettingsRoute>;
  current: SettingsPageId;
  onNavigate: (page: SettingsPageId) => void;
}) {
  const { label, items, current, onNavigate } = props;
  return (
    <div className="settings-shell-group">
      <p className="settings-shell-group-label">{label}</p>
      {items.map((page) => (
        <a
          key={page.id}
          className="settings-shell-item"
          href={page.path}
          aria-current={page.id === current ? 'page' : undefined}
          onClick={(e) => intercept(e, () => onNavigate(page.id))}
        >
          {page.label}
        </a>
      ))}
    </div>
  );
}

/**
 * Two-column settings layout: a grouped navigation sidebar and the open page beside it.
 * Items are real links, so middle-click and copy-link keep working; plain clicks navigate in-app.
 * Groups with no available page are not rendered. On narrow screens the sidebar becomes one
 * horizontally scrolling row above the page.
 */
export function SettingsShell(props: SettingsShellProps) {
  const { pages, current, onNavigate, onChat, children } = props;
  return (
    <div className="settings-shell">
      <nav className="settings-shell-nav" aria-label="Settings">
        <a className="settings-shell-chat" href="/" onClick={(e) => intercept(e, onChat)}>
          ← Chat
        </a>
        {GROUPS.map((group) => {
          const items = SETTINGS_PAGES.filter((p) => group.match(p) && pages.includes(p.id));
          if (items.length === 0) return null;
          const shared = { label: group.label, items, current, onNavigate };
          return <NavGroup key={group.label} {...shared} />;
        })}
      </nav>
      <div className="settings-shell-page">{children}</div>
    </div>
  );
}
