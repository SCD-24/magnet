import { useState } from 'react';
import type { Agent } from '../api';
import type { StepUpState } from '../auth';
import type { AgentChatLink } from './AgentMessageCard';
import type { ReopenTarget } from './useChat';

/** The slice of ChatViewProps that decides the initial and requested selection. */
export interface SelectionProps {
  agents: Agent[];
  /** Archived agents: they stay selectable (to unarchive or delete them) but are not listed. */
  archivedAgents?: Agent[];
  resume?: StepUpState;
  focus?: StepUpState;
  focusComposer?: boolean;
  openAgent?: { id: string; nonce: number };
  /** Agents hidden from the rail: the initial selection skips them. */
  hiddenIds?: ReadonlySet<string>;
}

function initialAgentId({ agents, resume, focus, hiddenIds }: SelectionProps): string {
  const target = resume ?? focus;
  const resumed = agents.find((candidate) => candidate.id === target?.agentId);
  const firstShown = agents.find((candidate) => !hiddenIds?.has(candidate.id));
  return (resumed ?? firstShown ?? agents[0]).id;
}

interface Selection {
  agentId: string;
  roomId?: string;
  target: Pick<SelectionProps, 'resume' | 'focus' | 'focusComposer'>;
  reopen?: ReopenTarget & { nonce: number };
  /** Bumped by New chat: the conversation starts a fresh thread instead of the latest one. */
  fresh?: number;
}

function selectionOf(agentId: string, focusComposer: boolean): Selection {
  return { agentId, target: { focusComposer } };
}

/** New chat: the same agent with a fresh thread and the composer focused. */
function freshSelection(cur: Selection): Selection {
  return { ...selectionOf(cur.agentId, true), fresh: (cur.fresh ?? 0) + 1 };
}

function initialSelection(props: SelectionProps): Selection {
  const { resume, focus, focusComposer } = props;
  return { agentId: initialAgentId(props), target: { resume, focus, focusComposer } };
}

function findSelected(props: SelectionProps, id: string): Agent {
  const match = (candidate: Agent): boolean => candidate.id === id;
  return props.agents.find(match) ?? props.archivedAgents?.find(match) ?? props.agents[0];
}

/**
 * The props the selected conversation gets. resume and focus are always keys, even when undefined,
 * so they override ChatView's own top-level ones: another agent must not inherit an approval thread.
 */
function selectedProps(agent: Agent, sel: Selection) {
  const { resume, focus } = sel.target;
  return {
    agent,
    ...sel.target,
    resume,
    focus,
    reopen: sel.reopen,
    fresh: sel.fresh !== undefined,
  };
}

/** Selected agent or room, with the reopen target of a card link. */
export function useSelection(props: SelectionProps) {
  const [sel, setSel] = useState<Selection>(() => initialSelection(props));
  const [openedNonce, setOpenedNonce] = useState(props.openAgent?.nonce);
  const request = props.openAgent;
  // Adjusting state during render avoids a frame showing the previous agent.
  if (request && request.nonce !== openedNonce && props.agents.some((a) => a.id === request.id)) {
    setOpenedNonce(request.nonce);
    setSel(selectionOf(request.id, true));
  }
  const select = (id: string, link?: ReopenTarget): void =>
    setSel((cur) => ({
      ...selectionOf(id, false),
      reopen: link && { ...link, nonce: (cur.reopen?.nonce ?? 0) + 1 },
    }));
  const agent = findSelected(props, sel.agentId);
  return {
    select,
    openAgentChat: (link: AgentChatLink): void => select(link.agentId, link),
    agent,
    roomId: sel.roomId,
    selectRoom: (roomId: string | undefined): void => setSel((cur) => ({ ...cur, roomId })),
    newChat: (): void => setSel(freshSelection),
    /** Changes with every New chat, so the conversation remounts. */
    freshNonce: sel.fresh ?? 0,
    selected: selectedProps(agent, sel),
  };
}
