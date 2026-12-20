import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { SETTINGS_PAGES, type SettingsPageId, type SettingsRoute } from './settingsRoutes';

export interface SettingsShellProps {
  pages: ReadonlyArray<SettingsPageId>;
  current: SettingsPageId;
  onNavigate: (page: SettingsPageId) => void;
  onChat: () => void;
  children: ReactNode;
}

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

interface NavFades {
  start: boolean;
  end: boolean;
}

function measureFades(nav: HTMLElement): NavFades {
  const max = nav.scrollWidth - nav.clientWidth;
  if (max <= 1) return { start: false, end: false };
  return { start: nav.scrollLeft > 1, end: nav.scrollLeft < max - 1 };
}

function revealCurrent(nav: HTMLElement): void {
  const link = nav.querySelector<HTMLElement>('[aria-current="page"]');
  if (link && typeof link.scrollIntoView === 'function') {
    link.scrollIntoView({ block: 'nearest', inline: 'center' });
  }
}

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
