import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { SETTINGS_TABS, type SettingsTabId } from '../settingsLink';

/** Props of SettingsTabs. */
export interface SettingsTabsProps {
  active: SettingsTabId;
  onSelect: (tab: SettingsTabId) => void;
  panels: Record<SettingsTabId, ReactNode>;
}

function nextIndex(key: string, index: number): number | undefined {
  const last = SETTINGS_TABS.length - 1;
  if (key === 'ArrowRight') return index === last ? 0 : index + 1;
  if (key === 'ArrowLeft') return index === 0 ? last : index - 1;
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

function TabList({ active, onSelect }: Pick<SettingsTabsProps, 'active' | 'onSelect'>) {
  const refs: TabRefs = useRef({});
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const index = SETTINGS_TABS.findIndex((tab) => tab.id === active);
    const next = SETTINGS_TABS[nextIndex(event.key, index) ?? -1];
    if (!next) return;
    event.preventDefault();
    refs.current[next.id]?.focus();
    onSelect(next.id);
  };
  return (
    <div role="tablist" aria-label="Settings sections" className="settings-tabs">
      {SETTINGS_TABS.map((tab) => (
        <Tab key={tab.id} {...{ tab, refs, onSelect, onKeyDown }} selected={tab.id === active} />
      ))}
    </div>
  );
}

/**
 * Accessible tablist with one always-mounted tabpanel per tab.
 * @param props - active tab, selection handler and panel contents.
 * @returns the tablist and panels.
 */
export function SettingsTabs({ active, onSelect, panels }: SettingsTabsProps) {
  return (
    <>
      <TabList {...{ active, onSelect }} />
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
