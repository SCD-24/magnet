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

/** Wraps Show in sidebar and Archive so the rail's live region announces their result. */
export function withAnnouncements(
  rail: AgentRailProps,
  say: (text: string) => void,
): AgentRailProps {
  const { onUnhide, onArchive } = rail;
  return {
    ...rail,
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
