import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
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

/** Sidebar groups in display order; a group with no label renders its links without a heading. */
const GROUPS: ReadonlyArray<{
  key: string;
  label?: string;
  match: (page: SettingsRoute) => boolean;
}> = [
  { key: 'personal', label: 'You', match: (p) => p.group === 'personal' },
  { key: 'agent', label: 'Agents', match: (p) => p.group === 'agent' },
  { key: 'workspace', label: 'Workspace', match: (p) => p.group === 'workspace' },
  { key: 'admin', label: 'Admin', match: (p) => p.group === 'admin' },
  { key: 'about', match: (p) => p.group === 'about' },
];

function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function intercept(event: MouseEvent, action: () => void): void {
  if (!isPlainClick(event)) return;
  event.preventDefault();
  action();
}

/** Which edges of a horizontally scrolling element have content hidden beyond them. */
interface NavFades {
  start: boolean;
  end: boolean;
}

/** Measures hidden content on each horizontal edge; both false when nothing overflows. */
function measureFades(nav: HTMLElement): NavFades {
  const max = nav.scrollWidth - nav.clientWidth;
  if (max <= 1) return { start: false, end: false };
  return { start: nav.scrollLeft > 1, end: nav.scrollLeft < max - 1 };
}

/** Scrolls the current link into view; a no-op where scrollIntoView is unavailable (jsdom). */
function revealCurrent(nav: HTMLElement): void {
  const link = nav.querySelector<HTMLElement>('[aria-current="page"]');
  if (link && typeof link.scrollIntoView === 'function') {
    link.scrollIntoView({ block: 'nearest', inline: 'center' });
  }
}

/**
 * Keeps the current link visible in the narrow-screen nav row and tracks which edges still
 * have links beyond them, so the stylesheet can show a fade hint there.
 */
function useScrollingNav(current: SettingsPageId) {
  const ref = useRef<HTMLElement>(null);
  const [fades, setFades] = useState<NavFades>({ start: false, end: false });
  useEffect(() => {
    const nav = ref.current;
    if (!nav) return undefined;
    const update = () => {
      const next = measureFades(nav);
      setFades((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
    };
    revealCurrent(nav);
    update();
    nav.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      nav.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [current]);
  return { ref, fades };
}

function NavGroup(props: {
  label?: string;
  items: ReadonlyArray<SettingsRoute>;
  current: SettingsPageId;
  onNavigate: (page: SettingsPageId) => void;
}) {
  const { label, items, current, onNavigate } = props;
  return (
    <div className="settings-shell-group">
      {label && <p className="settings-shell-group-label">{label}</p>}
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

/** Renders every group that has at least one available page. */
function NavGroups(props: {
  pages: ReadonlyArray<SettingsPageId>;
  current: SettingsPageId;
  onNavigate: (page: SettingsPageId) => void;
}) {
  const { pages, current, onNavigate } = props;
  return GROUPS.map((group) => {
    const items = SETTINGS_PAGES.filter((p) => group.match(p) && pages.includes(p.id));
    if (items.length === 0) return null;
    return <NavGroup key={group.key} {...{ label: group.label, items, current, onNavigate }} />;
  });
}

/**
 * Two-column settings layout: a grouped navigation sidebar and the open page beside it.
 * Items are real links, so middle-click and copy-link keep working; plain clicks navigate in-app.
 * Groups with no available page are not rendered. On narrow screens the sidebar becomes one
 * horizontally scrolling row above the page that keeps the current link in view and fades the
 * edge(s) with more links beyond them.
 */
export function SettingsShell(props: SettingsShellProps) {
  const { pages, current, onNavigate, onChat, children } = props;
  const { ref, fades } = useScrollingNav(current);
  return (
    <div className="settings-shell">
      <nav
        ref={ref}
        className="settings-shell-nav"
        aria-label="Settings"
        data-fade-start={fades.start || undefined}
        data-fade-end={fades.end || undefined}
      >
        <a className="settings-shell-chat" href="/" onClick={(e) => intercept(e, onChat)}>
          ← Chat
        </a>
        <NavGroups pages={pages} current={current} onNavigate={onNavigate} />
      </nav>
      <div className="settings-shell-page">{children}</div>
    </div>
  );
}
