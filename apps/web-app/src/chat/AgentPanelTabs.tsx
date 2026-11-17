import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { shownTab, type AgentPanelTab } from './useAgentPanel';

/** Props of AgentPanelTabs. */
export interface AgentPanelTabsProps {
  active: AgentPanelTab;
  onSelect: (tab: AgentPanelTab) => void;
  overview: ReactNode;
  routines: ReactNode;
  computer: ReactNode;
  /** Plans tab; without it there is no Plans tab. */
  plans?: ReactNode;
  /** A plan waits on the user: the Plans tab shows a dot and says so. */
  plansNeedYou?: boolean;
}

interface TabDef {
  id: AgentPanelTab;
  label: string;
}

const OVERVIEW: TabDef = { id: 'overview', label: 'Overview' };
const ROUTINES: TabDef = { id: 'routines', label: 'Routines' };
const COMPUTER: TabDef = { id: 'computer', label: 'Computer' };
const PLANS: TabDef = { id: 'plans', label: 'Plans' };

/**
 * The tabs to show, in order: Overview, Routines, Computer, then Plans when the agent has plans.
 * @param hasPlans - whether the agent has at least one plan.
 * @returns the tab definitions.
 */
export function agentPanelTabs(hasPlans = false): TabDef[] {
  return hasPlans ? [OVERVIEW, ROUTINES, COMPUTER, PLANS] : [OVERVIEW, ROUTINES, COMPUTER];
}

function nextIndex(key: string, index: number, count: number): number | undefined {
  const last = count - 1;
  if (key === 'ArrowRight') return index === last ? 0 : index + 1;
  if (key === 'ArrowLeft') return index === 0 ? last : index - 1;
  if (key === 'Home') return 0;
  if (key === 'End') return last;
  return undefined;
}

type TabRefs = { current: Partial<Record<AgentPanelTab, HTMLButtonElement | null>> };

interface TabProps {
  tab: TabDef;
  selected: boolean;
  refs: TabRefs;
  onSelect: (tab: AgentPanelTab) => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  needsYou?: boolean;
}

/** A dot after the tab label, also said in text. */
function NeedsYou() {
  return (
    <>
      <span className="qs-unread-dot" style={{ marginLeft: 'var(--space-1)' }} aria-hidden="true" />
      <span className="visually-hidden"> needs you</span>
    </>
  );
}

function Tab({ tab, selected, refs, onSelect, onKeyDown, needsYou }: TabProps) {
  return (
    <button
      ref={(node) => {
        refs.current[tab.id] = node;
      }}
      type="button"
      role="tab"
      id={`agent-panel-tab-${tab.id}`}
      className="agent-panel-tab"
      aria-selected={selected}
      aria-controls={`agent-panel-tabpanel-${tab.id}`}
      tabIndex={selected ? 0 : -1}
      onClick={() => onSelect(tab.id)}
      onKeyDown={onKeyDown}
    >
      {tab.label}
      {needsYou && <NeedsYou />}
    </button>
  );
}

/** Roving-tabindex keyboard handling with wrap-around and automatic activation. */
function useTabKeys(tabs: TabDef[], active: AgentPanelTab, onSelect: (tab: AgentPanelTab) => void) {
  const refs: TabRefs = useRef({});
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const index = tabs.findIndex((tab) => tab.id === active);
    const next = tabs[nextIndex(event.key, index, tabs.length) ?? -1];
    if (!next) return;
    event.preventDefault();
    refs.current[next.id]?.focus();
    onSelect(next.id);
  };
  return { refs, onKeyDown };
}

/**
 * Sticky tab row (Overview, Routines, Computer, and Plans when given) above one always-mounted
 * tabpanel per tab, so unsaved edits in Overview survive switching tabs. Arrow keys, Home and End
 * move and activate.
 * @param props - active tab, selection handler, the content of each tab and the Plans needs flag.
 * @returns the tablist and the scrolling panel body.
 */
export function AgentPanelTabs({ active, onSelect, plansNeedYou, ...panels }: AgentPanelTabsProps) {
  const hasPlans = panels.plans !== undefined;
  const tabs = agentPanelTabs(hasPlans);
  const current = shownTab(active, hasPlans);
  const { refs, onKeyDown } = useTabKeys(tabs, current, onSelect);
  return (
    <>
      <div role="tablist" aria-label="Agent sections" className="agent-panel-tabs">
        {tabs.map((tab) => (
          <Tab
            key={tab.id}
            {...{ tab, refs, onSelect, onKeyDown }}
            selected={tab.id === current}
            needsYou={tab.id === PLANS.id && plansNeedYou === true}
          />
        ))}
      </div>
      <TabPanels tabs={tabs} current={current} panels={panels} />
    </>
  );
}

function TabPanels(props: {
  tabs: TabDef[];
  current: AgentPanelTab;
  panels: Partial<Record<AgentPanelTab, ReactNode>>;
}) {
  return (
    <div className="agent-panel-body">
      {props.tabs.map((tab) => (
        <div
          key={tab.id}
          role="tabpanel"
          id={`agent-panel-tabpanel-${tab.id}`}
          className="agent-panel-tabpanel"
          aria-labelledby={`agent-panel-tab-${tab.id}`}
          hidden={tab.id !== props.current}
          tabIndex={0}
        >
          {props.panels[tab.id]}
        </div>
      ))}
    </div>
  );
}
