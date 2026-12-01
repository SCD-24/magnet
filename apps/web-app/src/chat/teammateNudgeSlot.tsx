import type { ReactNode } from 'react';
import type { Agent } from '../api';
import { useNudgeDismissal } from '../onboarding/nudges';
import { TeammateNudge } from '../onboarding/TeammateNudge';
import { hasOpenQuestion } from './questions';
import type { Chat } from './useChat';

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
function settled({ chat, secretWaiting }: TeammateNudgeInput): boolean {
  const { state, approvals, questions } = chat;
  if (secretWaiting || chat.history !== 'idle' || chat.archived || state.working) return false;
  if (approvals.state.approvals.length > 0) return false;
  return !hasOpenQuestion(questions);
}

/** Whether the card applies: this is the only live agent's chat, and it has an agent reply. */
function applies(input: TeammateNudgeInput): boolean {
  const { agent, agents, chat } = input;
  const live = agents.filter((one) => one.status !== 'archived');
  if (live.length !== 1 || live[0]?.id !== agent.id) return false;
  return settled(input) && chat.state.turns.some((turn) => turn.role === 'agent');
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
