import { useMemo, type ReactNode } from 'react';
import type { Agent } from '../api';
import type { RailSectionView } from './RailSectionGroup';
import type { RailSectionsState } from './railSections';
import { useSectionActions, type SectionActions } from './sectionActions';
import type { RailDrawer } from './useRailDrawer';
import { useRailSections, type RailSections } from './useRailSections';

/** What ChatView hands to the rail for the agent lists and user-made sections. */
export interface RailSectionsProps {
  /** Agents that are in no section: the TEAMMATES list. */
  agents: Agent[];
  /** Every agent the rail shows (not hidden), in or out of a section. */
  visible: Agent[];
  /** Hidden agents, listed in the Hidden group whatever their section. */
  hiddenAgents: Agent[];
  sections: RailSectionView[];
  onToggleSection: (id: string, open: boolean) => void;
}

/** The lists to draw plus the actions on the sections. */
export interface RailSectionViews extends RailSectionsProps {
  control: RailSections;
}

function splitAgents(
  all: Agent[],
  hiddenIds: ReadonlySet<string>,
  state: RailSectionsState,
  onToggleSection: RailSectionsProps['onToggleSection'],
): RailSectionsProps {
  const shown = all.filter((a) => !hiddenIds.has(a.id));
  const visible = shown.length > 0 ? shown : all;
  const placed = new Set<string>();
  const sections = state.sections.map((s) => {
    const members = new Set(s.agentIds);
    const agents = visible.filter((a) => members.has(a.id));
    agents.forEach((a) => placed.add(a.id));
    return { id: s.id, name: s.name, open: s.open, agents };
  });
  return {
    agents: visible.filter((a) => !placed.has(a.id)),
    visible,
    hiddenAgents: all.filter((a) => hiddenIds.has(a.id) && !visible.includes(a)),
    sections,
    onToggleSection,
  };
}

/**
 * Splits the agents into the rail's lists. Visible agents keep their order. Hidden agents stay in
 * the Hidden group and archived agents under ARCHIVED; both keep their section membership. If every
 * agent is hidden, all of them are shown, as the rail did before sections.
 * @param scope - who the sections belong to (the username).
 * @param lists - the active and archived agents.
 * @param hiddenIds - ids of the hidden agents.
 * @returns the lists to draw, the open/close handler and the section actions (`control`).
 */
export function useRailSectionViews(
  scope: string,
  lists: { agents: Agent[]; archivedAgents?: Agent[] },
  hiddenIds: ReadonlySet<string>,
): RailSectionViews {
  const { agents: all, archivedAgents } = lists;
  const agentIds = useMemo(() => new Set(all.map((a) => a.id)), [all]);
  const archivedIds = useMemo(
    () => new Set((archivedAgents ?? []).map((a) => a.id)),
    [archivedAgents],
  );
  const control = useRailSections(scope, agentIds, archivedIds);
  const { state, setOpen } = control;
  const views = useMemo(
    () => splitAgents(all, hiddenIds, state, setOpen),
    [state, all, hiddenIds, setOpen],
  );
  return useMemo(() => ({ ...views, control }), [views, control]);
}

/**
 * The rail's lists, section handlers and the section name dialog, for ChatView.
 * @param scope - who the sections belong to (the username).
 * @param lists - the active and archived agents.
 * @param hiddenIds - ids of the hidden agents.
 * @param drawer - the phone drawer, which closes before the dialog opens.
 * @returns the lists, the handlers (create, rename, delete, reorder, move an agent), the dialog to render and the notice.
 */
export function useRailSectionWiring(
  scope: string,
  lists: { agents: Agent[]; archivedAgents?: Agent[] },
  hiddenIds: ReadonlySet<string>,
  drawer: RailDrawer,
): RailSectionsProps &
  SectionActions['handlers'] & { sectionDialog: ReactNode; notice: SectionActions['notice'] } {
  const { control, ...views } = useRailSectionViews(scope, lists, hiddenIds);
  const { handlers, dialog, notice } = useSectionActions(control, drawer, lists.agents);
  return { ...views, ...handlers, sectionDialog: dialog, notice };
}
