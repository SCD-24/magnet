import { useMemo } from 'react';
import type { Agent } from '../api';
import type { RailSectionView } from './RailSectionGroup';
import type { RailSectionsState } from './railSections';
import { useRailSections } from './useRailSections';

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
 * @returns the lists to draw and the open/close handler.
 */
export function useRailSectionViews(
  scope: string,
  lists: { agents: Agent[]; archivedAgents?: Agent[] },
  hiddenIds: ReadonlySet<string>,
): RailSectionsProps {
  const { agents: all, archivedAgents } = lists;
  const agentIds = useMemo(() => new Set(all.map((a) => a.id)), [all]);
  const archivedIds = useMemo(
    () => new Set((archivedAgents ?? []).map((a) => a.id)),
    [archivedAgents],
  );
  const { state, setOpen } = useRailSections(scope, agentIds, archivedIds);
  return useMemo(
    () => splitAgents(all, hiddenIds, state, setOpen),
    [state, all, hiddenIds, setOpen],
  );
}
