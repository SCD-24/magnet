import type { ApiEvent } from '../api';
import type { ChatState, Turn } from './chatTypes';

/** Event type the agent runtime records when it gives up waking an agent for a message. */
export const TYPE_WAKE_ABANDONED = 'agent_wake.event_abandoned';

/** The abandon code of an agent that has no active version (what the runtime records). */
const CODE_MISSING_VERSION = 'missing_active_version';

const USER_EVENT_PREFIX = 'user-event-';

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

/** The user turn the abandoned message became: its own event's turn, else the latest one. */
function userTurnOf(turns: Turn[], eventId: string): Turn | undefined {
  const own = turns.find((turn) => turn.id === USER_EVENT_PREFIX + eventId);
  return own ?? [...turns].reverse().find((turn) => turn.role === 'user');
}

/** The state with one send no longer awaiting its task; not working once nothing is pending. */
function settled(state: ChatState): ChatState {
  const awaiting = Math.max(0, state.awaiting - 1);
  const working = state.pending.length > 0 || awaiting > 0;
  return { ...state, awaiting, working, phase: working ? state.phase : 'thinking' };
}

/**
 * An agent_wake.event_abandoned event in this thread: the agent had no active version, so it never
 * got the user's message. Appends ONE failure card per (message, agent), so a replay or a reload
 * shows it once, and settles the send that was waiting for a task (no task will ever come, so the
 * pending row and the stalled card go). Other abandon codes and other threads are ignored.
 * @param state - current state.
 * @param event - the event; payload carries threadId, code, eventId and agentId.
 * @param threadId - the thread the conversation shows.
 * @returns the next state.
 */
export function applyWakeAbandoned(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const { payload } = event;
  if (text(payload, 'threadId') !== threadId) return state;
  if (text(payload, 'code') !== CODE_MISSING_VERSION) return state;
  const agentId = text(payload, 'agentId') || (event.agent_id ?? '');
  const eventId = text(payload, 'eventId') || event.id;
  const id = 'abandoned-' + eventId + '-' + agentId;
  if (state.turns.some((turn) => turn.id === id)) return state;
  const user = userTurnOf(state.turns, eventId);
  const turn: Turn = {
    id,
    role: 'failure',
    text: '',
    code: 'no_active_version',
    eventId: event.id,
    at: event.occurred_at ?? new Date().toISOString(),
  };
  if (agentId !== '') turn.agentId = agentId;
  if (user) {
    turn.userTurnId = user.id;
    turn.retryCount = state.retries[user.id] ?? 0;
  }
  return settled({ ...state, turns: [...state.turns, turn] });
}

type ApplyEvent = (state: ChatState, event: ApiEvent, threadId: string) => ChatState;

/** The reducer of the abandoned-wake event, by event type. */
export const WAKE_ABANDONED_EVENTS: ReadonlyMap<string, ApplyEvent> = new Map([
  [TYPE_WAKE_ABANDONED, applyWakeAbandoned],
]);
