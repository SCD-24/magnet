import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { SETTINGS_PAGES, type SettingsPageId, type SettingsRoute } from './settingsRoutes';
import { searchSettings, type SettingsSearchEntry } from './settingsSearchIndex';
import { MOBILE_QUERY } from '../chat/breakpoints';
import { useMediaQuery } from '../chat/useMediaQuery';
import { ColumnResizeHandle } from '../layout/ColumnResizeHandle';
import { useSettingsSidebarColumn } from '../layout/useResizableColumns';

export interface SettingsShellProps {
  pages: ReadonlyArray<SettingsPageId>;
  current: SettingsPageId;
  onNavigate: (page: SettingsPageId, row?: string) => void;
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
  nav
    .querySelector<HTMLElement>('[aria-current="page"]')
    ?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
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

function SearchResults({
  results,
  active,
  onPick,
}: {
  results: SettingsSearchEntry[];
  active: number;
  onPick: (entry: SettingsSearchEntry) => void;
}) {
  if (results.length === 0) {
    return (
      <div className="settings-shell-results" role="status">
        <p className="settings-shell-empty">No matching settings.</p>
      </div>
    );
  }
  return (
    <div className="settings-shell-results" role="listbox" aria-label="Matching settings">
      {results.map((entry, index) => (
        <button
          key={entry.id}
          type="button"
          role="option"
          aria-selected={index === active}
          className="settings-shell-result"
          onClick={() => onPick(entry)}
        >
          <span className="settings-shell-result-title">{entry.title}</span>
          <span className="settings-shell-result-page">{entry.pageLabel}</span>
        </button>
      ))}
    </div>
  );
}

function ShellSearch({
  pages,
  onNavigate,
}: {
  pages: ReadonlyArray<SettingsPageId>;
  onNavigate: (page: SettingsPageId, row?: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const results = searchSettings(query, pages);
  const pick = (entry: SettingsSearchEntry): void => {
    onNavigate(entry.page, entry.row);
    setQuery('');
    setActive(0);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape' && query) {
      event.preventDefault();
      setQuery('');
      setActive(0);
    } else if (event.key === 'ArrowDown' && results.length > 0) {
      event.preventDefault();
      setActive((i) => (i + 1) % results.length);
    } else if (event.key === 'ArrowUp' && results.length > 0) {
      event.preventDefault();
      setActive((i) => (i - 1 + results.length) % results.length);
    } else if (event.key === 'Enter' && results[active]) {
      event.preventDefault();
      pick(results[active]);
    }
  };
  return (
    <div className="settings-shell-search">
      <label htmlFor="settings-shell-search-input" className="visually-hidden">
        Search settings
      </label>
      <input
        id="settings-shell-search-input"
        type="search"
        className="input settings-shell-search-input"
        placeholder="Search settings…"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
        }}
        onKeyDown={onKeyDown}
      />
      {query.trim() !== '' && <SearchResults results={results} active={active} onPick={pick} />}
    </div>
  );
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
  const mobile = useMediaQuery(MOBILE_QUERY);
  const resizable = !mobile;
  const columns = useSettingsSidebarColumn(resizable);
  return (
    <div
      ref={columns.containerRef}
      className="settings-shell"
      style={columns.style}
      data-resizing={columns.resizing ? 'true' : undefined}
    >
      <div className="settings-shell-sidebar">
        <ShellSearch pages={pages} onNavigate={onNavigate} />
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
      </div>
      {resizable && (
        <ColumnResizeHandle
          edge="left"
          label="Resize settings sidebar"
          offsetCssVar="--settings-sidebar-width"
          onDragStateChange={columns.setResizing}
          {...columns.sidebar}
        />
      )}
      <div className="settings-shell-page">{children}</div>
    </div>
  );
}
