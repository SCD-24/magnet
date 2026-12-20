import type { ReactNode } from 'react';
import type { Agent } from '../api';
import { useNudgeDismissal } from '../onboarding/nudges';
import { RoomHintCard } from '../onboarding/RoomHintCard';
import { TeammateNudge } from '../onboarding/TeammateNudge';
import { NARROW_QUERY } from './breakpoints';
import { hasOpenQuestion } from './questions';
import type { Chat } from './useChat';
import { useMediaQuery } from './useMediaQuery';

const TEAMMATE_TEMPLATE = 'dev';

const DEFAULT_SCOPE = 'default';

export interface TeammateNudgeInput {
  agent: Agent;
  agents: Agent[];
  chat: Chat;
  scope?: string;
  onNewAgentFrom?: (template: string) => void;
  secretWaiting?: boolean;
}

function settled({
  chat,
  secretWaiting,
}: Pick<TeammateNudgeInput, 'chat' | 'secretWaiting'>): boolean {
  const { state, approvals, questions } = chat;
  if (secretWaiting || chat.history !== 'idle' || chat.archived || state.working) return false;
  if (approvals.state.approvals.length > 0) return false;
  return !hasOpenQuestion(questions);
}

function hasAgentTurn(turns: Chat['state']['turns']): boolean {
  return turns.some((turn) => turn.role === 'agent');
}

function applies(input: TeammateNudgeInput): boolean {
  const { agent, agents, chat } = input;
  const live = agents.filter((one) => one.status !== 'archived');
  if (live.length !== 1 || live[0]?.id !== agent.id) return false;
  return settled(input) && hasAgentTurn(chat.state.turns);
}

export function useTeammateNudge(input: TeammateNudgeInput): ReactNode {
  const scope = input.scope ?? DEFAULT_SCOPE;
  const { dismissed, dismiss } = useNudgeDismissal('teammate', scope);
  const { onNewAgentFrom } = input;
  if (dismissed || !onNewAgentFrom || !applies(input)) return null;
  return <TeammateNudge onNewAgent={() => onNewAgentFrom(TEAMMATE_TEMPLATE)} onDismiss={dismiss} />;
}

export interface RoomHint {
  label: string;
  onNewRoom: () => void;
}

export interface ThreadNudges {
  teammate: ReactNode;
  roomHint: (as: 'li' | 'div') => ReactNode;
}

export interface ThreadNudgesInput extends Omit<TeammateNudgeInput, 'scope'> {
  storageScope?: string;
  roomHint?: RoomHint;
}

function useRoomHint(input: ThreadNudgesInput): ThreadNudges['roomHint'] {
  const { dismissed, dismiss } = useNudgeDismissal('room', input.storageScope ?? DEFAULT_SCOPE);
  const narrow = useMediaQuery(NARROW_QUERY);
  const { roomHint, chat } = input;
  const { turns } = chat.state;
  const shows = roomHint && settled(input) && (turns.length === 0 || hasAgentTurn(turns));
  if (dismissed || !narrow || !shows) return () => null;
  return function roomHintCard(as) {
    return <RoomHintCard {...roomHint} onDismiss={dismiss} as={as} />;
  };
}

export function useThreadNudges(input: ThreadNudgesInput): ThreadNudges {
  const teammate = useTeammateNudge({ ...input, scope: input.storageScope });
  return { teammate, roomHint: useRoomHint(input) };
}
