import { useEffect, useRef } from 'react';
import { formatHandle } from './handle';
import type { AgentRailProps } from './AgentRail';
import type { AgentMarkState } from './AgentMark';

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

/**
 * The sentence a live region says when an agent starts waiting for the user or fails; nothing for
 * the other states, which are not worth interrupting for.
 * @param handle - the agent's display handle, such as '@bolt'.
 * @param state - the agent's new state.
 * @returns the sentence, or undefined.
 */
export function activityAnnouncement(handle: string, state?: AgentMarkState): string | undefined {
  if (state === 'waiting') return handle + ' is waiting for you.';
  if (state === 'blocked') return handle + ' failed.';
  return undefined;
}

/**
 * Says through the rail's live region when an agent other than the open one starts waiting for the
 * user or fails. The open agent is announced by the chat header, so nothing is said twice. Only
 * a change is said: states present at mount are not.
 * @param rail - the rail props (activity, selection and the agent lists).
 * @param say - sets the live region text.
 */
export function useActivityAnnouncements(rail: AgentRailProps, say: (text: string) => void): void {
  const { activity, selectedId } = rail;
  const previous = useRef(activity);
  const latest = useRef(rail);
  latest.current = rail;
  useEffect(() => {
    const before = previous.current;
    previous.current = activity;
    if (!activity) return;
    const said = Object.entries(activity)
      .filter(([id, state]) => id !== selectedId && before?.[id] !== state)
      .map(([id, state]) => activityAnnouncement(handleOf(latest.current, id), state))
      .filter((text): text is string => text !== undefined);
    if (said.length > 0) say(said.join(' '));
  }, [activity, selectedId, say]);
}
