import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { Agent } from '../api';
import type { StepUpState } from '../auth';
import type { AgentChatLink } from './AgentMessageCard';
import {
  readLastConversation,
  writeLastConversation,
  type LastConversation,
} from './lastConversation';
import type { ReopenTarget } from './useChat';

/** The slice of ChatViewProps that decides the initial and requested selection. */
export interface SelectionProps {
  agents: Agent[];
  /** Archived agents: they stay selectable (to unarchive or delete them) but are not listed. */
  archivedAgents?: Agent[];
  resume?: StepUpState;
  focus?: StepUpState;
  focusComposer?: boolean;
  openAgent?: { id: string; nonce: number; link?: ReopenTarget };
  /** Agents hidden from the rail: the initial selection skips them. */
  hiddenIds?: ReadonlySet<string>;
  /** Whose last conversation to restore and remember (the username). */
  storageScope: string;
}

/** The approval's agent, else the remembered one (hidden or not), else the first shown. */
function initialAgentId(props: SelectionProps, last?: LastConversation): string {
  const { agents, resume, focus, hiddenIds } = props;
  const listed = (id?: string) => agents.find((candidate) => candidate.id === id);
  const resumed = listed((resume ?? focus)?.agentId);
  const remembered = listed(last?.type === 'agent' ? last.id : undefined);
  const firstShown = agents.find((candidate) => !hiddenIds?.has(candidate.id));
  return (resumed ?? remembered ?? firstShown ?? agents[0]).id;
}

interface Selection {
  agentId: string;
  roomId?: string;
  target: Pick<SelectionProps, 'resume' | 'focus' | 'focusComposer'>;
  reopen?: ReopenTarget & { nonce: number };
  /** Bumped by New chat: the conversation starts a fresh thread instead of the latest one. */
  fresh?: number;
  /** The remembered room still being checked; no agent is shown meanwhile. */
  pendingRoomId?: string;
  /** True while the room opened from storage has kept the agent behind it off screen. */
  unseen?: boolean;
  /** Set when the fallback replaced the remembered room: it is not stored until a navigation. */
  unsaved?: boolean;
}

function selectionOf(agentId: string, focusComposer: boolean): Selection {
  return { agentId, target: { focusComposer } };
}

/** The user picks an agent, possibly through a card link that reopens one of its threads. */
function picked(cur: Selection, id: string, link?: ReopenTarget): Selection {
  const reopen = link && { ...link, nonce: (cur.reopen?.nonce ?? 0) + 1 };
  return { ...selectionOf(id, false), reopen };
}

/** New chat: the same agent with a fresh thread and the composer focused. */
function freshSelection(cur: Selection): Selection {
  return { ...selectionOf(cur.agentId, true), fresh: (cur.fresh ?? 0) + 1 };
}

function initialSelection(props: SelectionProps, last?: LastConversation): Selection {
  const { resume, focus, focusComposer } = props;
  return { agentId: initialAgentId(props, last), target: { resume, focus, focusComposer } };
}

/** The first selection, pending while a remembered room is checked (never over an approval). */
function startOf(props: SelectionProps): Selection {
  const last = readLastConversation(props.storageScope);
  const approval = props.resume ?? props.focus;
  const pendingRoomId = !approval && last?.type === 'room' ? last.id : undefined;
  const unseen = pendingRoomId !== undefined;
  return { ...initialSelection(props, last), pendingRoomId, unseen };
}

/** The user opens a room, or leaves one for the agent's chat (which is then on screen). */
function withRoom(cur: Selection, roomId: string | undefined): Selection {
  const unseen = roomId !== undefined && cur.unseen;
  return { ...cur, roomId, unseen, pendingRoomId: undefined, unsaved: false };
}

/** Opens the checked room, unless the selection has moved on from it. */
function restored(cur: Selection, roomId: string): Selection {
  if (cur.pendingRoomId !== roomId) return cur;
  return { ...cur, roomId, pendingRoomId: undefined };
}

/** Ends a failed check: the fallback agent is shown but not stored. */
function fallbackShown(cur: Selection): Selection {
  if (cur.pendingRoomId === undefined) return cur;
  return { ...cur, pendingRoomId: undefined, unseen: false, unsaved: true };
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

/** Stores the open conversation; nothing is written while a room is pending or after it failed. */
function useLastConversation(scope: string, sel: Selection, agentId: string): void {
  const skip = sel.pendingRoomId !== undefined || sel.unsaved === true;
  useEffect(() => {
    if (skip) return;
    const { roomId } = sel;
    const open: LastConversation =
      roomId === undefined ? { type: 'agent', id: agentId } : { type: 'room', id: roomId };
    writeLastConversation(scope, open);
  }, [scope, sel, agentId, skip]);
}

/** The changes of the open room, by the user or by the check of the remembered one. */
function useRoomSelection(setSel: Dispatch<SetStateAction<Selection>>) {
  return {
    selectRoom: (roomId: string | undefined): void => setSel((cur) => withRoom(cur, roomId)),
    restoreRoom: useCallback((roomId: string) => setSel((cur) => restored(cur, roomId)), [setSel]),
    showFallback: useCallback(() => setSel(fallbackShown), [setSel]),
  };
}

/** Applies each new open-agent request for a listed agent, with the composer focused. */
function useOpenRequest(props: SelectionProps, setSel: Dispatch<SetStateAction<Selection>>): void {
  const [openedNonce, setOpenedNonce] = useState(props.openAgent?.nonce);
  const request = props.openAgent;
  // Adjusting state during render avoids a frame showing the previous agent.
  if (request && request.nonce !== openedNonce && props.agents.some((a) => a.id === request.id)) {
    setOpenedNonce(request.nonce);
    const { link } = request;
    setSel((cur) =>
      link
        ? { ...picked(cur, request.id, link), target: { focusComposer: true } }
        : selectionOf(request.id, true),
    );
  }
}

/** Selected agent or room, with the reopen target of a card link. */
export function useSelection(props: SelectionProps) {
  const [sel, setSel] = useState<Selection>(() => startOf(props));
  useOpenRequest(props, setSel);
  const select = (id: string, link?: ReopenTarget): void => setSel((cur) => picked(cur, id, link));
  const agent = findSelected(props, sel.agentId);
  useLastConversation(props.storageScope, sel, agent.id);
  return {
    ...useRoomSelection(setSel),
    pendingRoomId: sel.pendingRoomId,
    /** True while the selected agent has not been on screen: it must not count as read. */
    agentUnseen: sel.unseen === true,
    select,
    openAgentChat: (link: AgentChatLink): void => select(link.agentId, link),
    agent,
    roomId: sel.roomId,
    newChat: (): void => setSel(freshSelection),
    /** Changes with every New chat, so the conversation remounts. */
    freshNonce: sel.fresh ?? 0,
    selected: selectedProps(agent, sel),
  };
}

/**
 * The selection as the rail sees it: an agent that is not on screen is not the current one.
 * @param selection - the selection.
 * @returns it, with an empty agent id while the agent is unseen.
 */
export function railSelection<T extends { agent: Agent; agentUnseen: boolean }>(selection: T): T {
  if (!selection.agentUnseen) return selection;
  return { ...selection, agent: { ...selection.agent, id: '' } };
}
