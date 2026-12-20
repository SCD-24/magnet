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

export interface SelectionProps {
  agents: Agent[];
  archivedAgents?: Agent[];
  resume?: StepUpState;
  focus?: StepUpState;
  focusComposer?: boolean;
  openAgent?: { id: string; nonce: number; link?: ReopenTarget };
  hiddenIds?: ReadonlySet<string>;
  storageScope: string;
}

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
  fresh?: number;
  pendingRoomId?: string;
  unseen?: boolean;
  unsaved?: boolean;
}

function selectionOf(agentId: string, focusComposer: boolean): Selection {
  return { agentId, target: { focusComposer } };
}

function picked(cur: Selection, id: string, link?: ReopenTarget): Selection {
  const reopen = link && { ...link, nonce: (cur.reopen?.nonce ?? 0) + 1 };
  return { ...selectionOf(id, false), reopen };
}

function freshSelection(cur: Selection): Selection {
  return { ...selectionOf(cur.agentId, true), fresh: (cur.fresh ?? 0) + 1 };
}

function initialSelection(props: SelectionProps, last?: LastConversation): Selection {
  const { resume, focus, focusComposer } = props;
  return { agentId: initialAgentId(props, last), target: { resume, focus, focusComposer } };
}

function startOf(props: SelectionProps): Selection {
  const last = readLastConversation(props.storageScope);
  const approval = props.resume ?? props.focus;
  const pendingRoomId = !approval && last?.type === 'room' ? last.id : undefined;
  const unseen = pendingRoomId !== undefined;
  return { ...initialSelection(props, last), pendingRoomId, unseen };
}

function withRoom(cur: Selection, roomId: string | undefined): Selection {
  const unseen = roomId !== undefined && cur.unseen;
  return { ...cur, roomId, unseen, pendingRoomId: undefined, unsaved: false };
}

function restored(cur: Selection, roomId: string): Selection {
  if (cur.pendingRoomId !== roomId) return cur;
  return { ...cur, roomId, pendingRoomId: undefined };
}

function fallbackShown(cur: Selection): Selection {
  if (cur.pendingRoomId === undefined) return cur;
  return { ...cur, pendingRoomId: undefined, unseen: false, unsaved: true };
}

function findSelected(props: SelectionProps, id: string): Agent {
  const match = (candidate: Agent): boolean => candidate.id === id;
  return props.agents.find(match) ?? props.archivedAgents?.find(match) ?? props.agents[0];
}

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

function useRoomSelection(setSel: Dispatch<SetStateAction<Selection>>) {
  return {
    selectRoom: (roomId: string | undefined): void => setSel((cur) => withRoom(cur, roomId)),
    restoreRoom: useCallback((roomId: string) => setSel((cur) => restored(cur, roomId)), [setSel]),
    showFallback: useCallback(() => setSel(fallbackShown), [setSel]),
  };
}

function useOpenRequest(props: SelectionProps, setSel: Dispatch<SetStateAction<Selection>>): void {
  const [openedNonce, setOpenedNonce] = useState(props.openAgent?.nonce);
  const request = props.openAgent;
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

export function useSelection(props: SelectionProps) {
  const [sel, setSel] = useState<Selection>(() => startOf(props));
  useOpenRequest(props, setSel);
  const select = (id: string, link?: ReopenTarget): void => setSel((cur) => picked(cur, id, link));
  const agent = findSelected(props, sel.agentId);
  useLastConversation(props.storageScope, sel, agent.id);
  return {
    ...useRoomSelection(setSel),
    pendingRoomId: sel.pendingRoomId,
    agentUnseen: sel.unseen === true,
    select,
    openAgentChat: (link: AgentChatLink): void => select(link.agentId, link),
    agent,
    roomId: sel.roomId,
    newChat: (): void => setSel(freshSelection),
    freshNonce: sel.fresh ?? 0,
    selected: selectedProps(agent, sel),
  };
}

export function railSelection<T extends { agent: Agent; agentUnseen: boolean }>(selection: T): T {
  if (!selection.agentUnseen) return selection;
  return { ...selection, agent: { ...selection.agent, id: '' } };
}
