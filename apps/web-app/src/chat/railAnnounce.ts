import { formatHandle } from './handle';
import type { AgentRailProps } from './AgentRail';

function handleOf(rail: AgentRailProps, id: string): string {
  const grouped = (rail.sections ?? []).flatMap((s) => s.agents);
  const all = [
    ...rail.agents,
    ...grouped,
    ...(rail.hiddenAgents ?? []),
    ...(rail.archivedAgents ?? []),
  ];
  const agent = all.find((a) => a.id === id);
  return agent ? formatHandle(agent.handle) : 'Agent';
}

/** `Section "Work" deleted. 3 agents moved to Teammates.`; the count is the agents the rail showed. */
export function sectionDeletedText(name: string, count: number): string {
  if (count === 0) return `Section "${name}" deleted.`;
  const noun = count === 1 ? 'agent' : 'agents';
  return `Section "${name}" deleted. ${String(count)} ${noun} moved to Teammates.`;
}

function announcedDelete(
  rail: AgentRailProps,
  remove: (id: string) => void,
  say: (text: string) => void,
) {
  return (id: string): void => {
    const section = rail.sections?.find((s) => s.id === id);
    remove(id);
    if (section) say(sectionDeletedText(section.name, section.agents.length));
  };
}

/** Wraps Show in sidebar, Archive and Delete section so the rail's live region announces their result. */
export function withAnnouncements(
  rail: AgentRailProps,
  say: (text: string) => void,
): AgentRailProps {
  const { onUnhide, onArchive, onDeleteSection } = rail;
  return {
    ...rail,
    onDeleteSection: onDeleteSection && announcedDelete(rail, onDeleteSection, say),
    onUnhide:
      onUnhide &&
      ((id: string): void => {
        onUnhide(id);
        say(`${handleOf(rail, id)} is back in the sidebar.`);
      }),
    onArchive:
      onArchive &&
      ((id: string): void => {
        onArchive(id);
        say(`${handleOf(rail, id)} archived.`);
      }),
  };
}
