import type { ReactNode } from 'react';
import type { Agent } from '../api';
import { useNudgeDismissal } from '../onboarding/nudges';
import { RoomHintCard } from '../onboarding/RoomHintCard';
import { TeammateNudge } from '../onboarding/TeammateNudge';
import { NARROW_QUERY } from './breakpoints';
import { hasOpenQuestion } from './questions';
import type { Chat } from './useChat';
import { useMediaQuery } from './useMediaQuery';

/** The definition the card's New agent opens with picked (a plain open when it is not on offer). */
const TEAMMATE_TEMPLATE = 'dev';

/** Storage scope when the app passes none, as the rail's. */
const DEFAULT_SCOPE = 'default';

/** What the card needs from the conversation. */
export interface TeammateNudgeInput {
  agent: Agent;
  agents: Agent[];
  chat: Chat;
  /** Who the dismissal belongs to (the username). */
  scope?: string;
  /** Opens the New agent modal with a definition picked; without it no card shows. */
  onNewAgentFrom?: (template: string) => void;
  /** A secret request of this thread still waits for a value. */
  secretWaiting?: boolean;
}

/** Whether the thread is quiet: loaded, nothing running, asked or waiting on the user. */
function settled({
  chat,
  secretWaiting,
}: Pick<TeammateNudgeInput, 'chat' | 'secretWaiting'>): boolean {
  const { state, approvals, questions } = chat;
  if (secretWaiting || chat.history !== 'idle' || chat.archived || state.working) return false;
  if (approvals.state.approvals.length > 0) return false;
  return !hasOpenQuestion(questions);
}

/** Whether an agent has replied in the thread. */
function hasAgentTurn(turns: Chat['state']['turns']): boolean {
  return turns.some((turn) => turn.role === 'agent');
}

/** Whether the card applies: this is the only live agent's chat, and it has an agent reply. */
function applies(input: TeammateNudgeInput): boolean {
  const { agent, agents, chat } = input;
  const live = agents.filter((one) => one.status !== 'archived');
  if (live.length !== 1 || live[0]?.id !== agent.id) return false;
  return settled(input) && hasAgentTurn(chat.state.turns);
}

/**
 * The "Add a teammate" card for the end of a 1:1 thread, or null. It shows for a user with exactly
 * one non-archived agent, after that agent's first reply and while nothing is pending (no running
 * turn, approval, question or secret request), until
 * "Not now" (stored per user). With a second agent it never shows, so nothing else is stored.
 * @param input - the agent, the session's agents, the chat and the callbacks.
 * @returns a list item to render at the end of the thread, or null.
 */
export function useTeammateNudge(input: TeammateNudgeInput): ReactNode {
  const scope = input.scope ?? DEFAULT_SCOPE;
  const { dismissed, dismiss } = useNudgeDismissal('teammate', scope);
  const { onNewAgentFrom } = input;
  if (dismissed || !onNewAgentFrom || !applies(input)) return null;
  return <TeammateNudge onNewAgent={() => onNewAgentFrom(TEAMMATE_TEMPLATE)} onDismiss={dismiss} />;
}

/** What the conversation needs to offer the first room: set only while the preset applies. */
export interface RoomHint {
  /** Label of the card's button ("New room with all agents"). */
  label: string;
  /** Opens the prefilled New room dialog. */
  onNewRoom: () => void;
}

/** The one-time cards of a conversation. */
export interface ThreadNudges {
  /** The "Add a teammate" card, or null; it goes last in the thread's list. */
  teammate: ReactNode;
  /** The first-room card as the given element (`li` in a thread list, `div` in the empty state), or null. */
  roomHint: (as: 'li' | 'div') => ReactNode;
}

/** Input of useThreadNudges: the teammate card's input plus the rooms control's hint. */
export interface ThreadNudgesInput extends Omit<TeammateNudgeInput, 'scope'> {
  storageScope?: string;
  roomHint?: RoomHint;
}

/**
 * The first-room card, on screens under 1024px only (the rail hides its own hint there). It shows
 * while the preset applies (two or more agents, no room), nothing is pending, and the thread is
 * empty or has an agent reply. "Not now" stores the rail hint's flag, so the two never disagree.
 */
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

/**
 * The cards a conversation may end with: "Add a teammate" for a user with one agent, the first-room
 * card for one with several agents and no room.
 * @param input - the agent, agents, chat, storage scope and the callbacks that open the dialogs.
 * @returns the cards.
 */
export function useThreadNudges(input: ThreadNudgesInput): ThreadNudges {
  const teammate = useTeammateNudge({ ...input, scope: input.storageScope });
  return { teammate, roomHint: useRoomHint(input) };
}
