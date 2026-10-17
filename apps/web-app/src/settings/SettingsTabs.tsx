import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { SETTINGS_TABS, type SettingsTabId } from '../settingsLink';

/** Props of SettingsTabs. */
export interface SettingsTabsProps {
  active: SettingsTabId;
  onSelect: (tab: SettingsTabId) => void;
  panels: Record<SettingsTabId, ReactNode>;
  /**
   * Axis of the tab list; decides which arrow keys move. Defaults to 'vertical', or
   * 'horizontal' on mobile widths where the tabs become a scrolling row.
   */
  orientation?: Orientation;
}

/** Layout axis of the tab list. */
export type Orientation = 'vertical' | 'horizontal';

const MOBILE_QUERY = '(max-width: 639px)';

function useDefaultOrientation(): Orientation {
  const [mobile, setMobile] = useState(() => window.matchMedia?.(MOBILE_QUERY).matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(MOBILE_QUERY);
    if (!query?.addEventListener) return undefined;
    const onChange = (event: MediaQueryListEvent): void => setMobile(event.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return mobile ? 'horizontal' : 'vertical';
}

const ARROWS: Record<Orientation, { forward: string; back: string }> = {
  vertical: { forward: 'ArrowDown', back: 'ArrowUp' },
  horizontal: { forward: 'ArrowRight', back: 'ArrowLeft' },
};

function nextIndex(key: string, index: number, orientation: Orientation): number | undefined {
  const last = SETTINGS_TABS.length - 1;
  const { forward, back } = ARROWS[orientation];
  if (key === forward) return index === last ? 0 : index + 1;
  if (key === back) return index === 0 ? last : index - 1;
  if (key === 'Home') return 0;
  if (key === 'End') return last;
  return undefined;
}

type TabRefs = { current: Partial<Record<SettingsTabId, HTMLButtonElement | null>> };

interface TabProps {
  tab: (typeof SETTINGS_TABS)[number];
  selected: boolean;
  refs: TabRefs;
  onSelect: (tab: SettingsTabId) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}

function Tab({ tab, selected, refs, onSelect, onKeyDown }: TabProps) {
  return (
    <button
      ref={(node) => {
        refs.current[tab.id] = node;
      }}
      type="button"
      role="tab"
      id={`settings-tab-${tab.id}`}
      className="settings-tab"
      aria-selected={selected}
      aria-controls={`settings-panel-${tab.id}`}
      tabIndex={selected ? 0 : -1}
      onClick={() => onSelect(tab.id)}
      onKeyDown={onKeyDown}
    >
      {tab.label}
    </button>
  );
}

function useTabKeys(
  active: SettingsTabId,
  onSelect: (tab: SettingsTabId) => void,
  orientation: Orientation,
) {
  const refs: TabRefs = useRef({});
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const index = SETTINGS_TABS.findIndex((tab) => tab.id === active);
    const next = SETTINGS_TABS[nextIndex(event.key, index, orientation) ?? -1];
    if (!next) return;
    event.preventDefault();
    refs.current[next.id]?.focus();
    onSelect(next.id);
  };
  return { refs, onKeyDown };
}

function TabList({
  active,
  onSelect,
  orientation,
}: Pick<SettingsTabsProps, 'active' | 'onSelect'> & { orientation: Orientation }) {
  const { refs, onKeyDown } = useTabKeys(active, onSelect, orientation);
  return (
    <div
      role="tablist"
      aria-label="Settings sections"
      aria-orientation={orientation}
      className="settings-tabs"
    >
      {SETTINGS_TABS.map((tab) => (
        <Tab key={tab.id} {...{ tab, refs, onSelect, onKeyDown }} selected={tab.id === active} />
      ))}
    </div>
  );
}

function TabPanels({ active, panels }: Pick<SettingsTabsProps, 'active' | 'panels'>) {
  return (
    <>
      {SETTINGS_TABS.map((tab) => (
        <div
          key={tab.id}
          role="tabpanel"
          id={`settings-panel-${tab.id}`}
          className="settings-tabpanel"
          aria-labelledby={`settings-tab-${tab.id}`}
          hidden={tab.id !== active}
          tabIndex={0}
        >
          {panels[tab.id]}
        </div>
      ))}
    </>
  );
}

/**
 * Accessible tablist with one always-mounted tabpanel per tab.
 * @param props - active tab, selection handler, panel contents and optional orientation.
 * @returns the tablist and panels.
 */
export function SettingsTabs({ active, onSelect, panels, orientation }: SettingsTabsProps) {
  const fallback = useDefaultOrientation();
  return (
    <>
      <TabList {...{ active, onSelect }} orientation={orientation ?? fallback} />
      <TabPanels active={active} panels={panels} />
    </>
  );
}
