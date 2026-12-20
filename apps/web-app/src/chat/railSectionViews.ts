import { useMemo, type ReactNode } from 'react';
import type { Agent } from '../api';
import type { RailSectionView } from './RailSectionGroup';
import type { RailSectionsState } from './railSections';
import { useSectionActions, type SectionActions } from './sectionActions';
import type { RailDrawer } from './useRailDrawer';
import { useRailSections, type RailSections } from './useRailSections';

export interface RailSectionsProps {
  agents: Agent[];
  visible: Agent[];
  hiddenAgents: Agent[];
  sections: RailSectionView[];
  onToggleSection: (id: string, open: boolean) => void;
}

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

export function useRailSectionWiring(
  scope: string,
  lists: { agents: Agent[]; archivedAgents?: Agent[] },
  hiddenIds: ReadonlySet<string>,
  drawer: RailDrawer,
): RailSectionsProps & SectionActions['handlers'] & { sectionDialog: ReactNode } {
  const { control, ...views } = useRailSectionViews(scope, lists, hiddenIds);
  const { handlers, dialog } = useSectionActions(control, drawer, lists.agents, hiddenIds);
  return { ...views, ...handlers, sectionDialog: dialog };
}
