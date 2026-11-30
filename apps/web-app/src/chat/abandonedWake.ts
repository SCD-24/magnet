import type { ApiEvent } from '../api';
import type { ChatState, Turn } from './chatTypes';
import { lastThreadUser } from './turnHelpers';

/** Event type the agent runtime records when it gives up waking an agent for a message. */
export const TYPE_WAKE_ABANDONED = 'agent_wake.event_abandoned';

/** The abandon code of an agent that has no active version (what the runtime records). */
const CODE_MISSING_VERSION = 'missing_active_version';
/** The abandon code of a wake a user pause held whose message was gone when the room resumed. */
const CODE_SOURCE_MISSING = 'source_missing';

/** Copy of the note a held wake that could not be replayed shows. */
export const SOURCE_MISSING_TEXT =
  'A message held while the room was paused was no longer there, so an agent was not woken for it.';

const USER_EVENT_PREFIX = 'user-event-';

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

/** The user turn the abandoned message became: its own event's turn, else the thread's latest. */
function userTurnOf(turns: Turn[], eventId: string): Turn | undefined {
  const own = turns.find((turn) => turn.id === USER_EVENT_PREFIX + eventId);
  return own ?? lastThreadUser(turns);
}

/** The state with one send no longer awaiting its task; not working once nothing is pending. */
function settled(state: ChatState): ChatState {
  const awaiting = Math.max(0, state.awaiting - 1);
  const working = state.pending.length > 0 || awaiting > 0;
  return { ...state, awaiting, working, phase: working ? state.phase : 'thinking' };
}

/** A held wake whose message was gone on resume: one plain note (nothing to retry). */
function sourceMissing(state: ChatState, id: string): ChatState {
  const turn: Turn = { id, role: 'note', text: SOURCE_MISSING_TEXT, reason: CODE_SOURCE_MISSING };
  return { ...state, turns: [...state.turns, turn] };
}

/**
 * An agent_wake.event_abandoned event in this thread: the agent had no active version, so it never
 * got the user's message. Appends ONE failure card per (message, agent), so a replay or a reload
 * shows it once, and settles the send that was waiting for a task (no task will ever come, so the
 * pending row and the stalled card go); a side question's card settles nothing and retries as one. A held wake whose message was gone on resume
 * (source_missing) shows one note instead. Other abandon codes and other threads are ignored.
 * @param state - current state.
 * @param event - the event; payload carries threadId, code, eventId and agentId.
 * @param threadId - the thread the conversation shows.
 * @returns the next state.
 */
export function applyWakeAbandoned(state: ChatState, event: ApiEvent, threadId: string): ChatState {
  const { payload } = event;
  const code = text(payload, 'code');
  if (text(payload, 'threadId') !== threadId) return state;
  if (code !== CODE_MISSING_VERSION && code !== CODE_SOURCE_MISSING) return state;
  const agentId = text(payload, 'agentId') || (event.agent_id ?? '');
  const eventId = text(payload, 'eventId') || event.id;
  const id = 'abandoned-' + eventId + '-' + agentId;
  if (state.turns.some((turn) => turn.id === id)) return state;
  if (code === CODE_SOURCE_MISSING) return sourceMissing(state, id);
  return failureCard(state, event, { id, agentId, eventId });
}

/** The failure card of a message whose agent had no active version; settles its send. */
function failureCard(
  state: ChatState,
  event: ApiEvent,
  { id, agentId, eventId }: Record<'id' | 'agentId' | 'eventId', string>,
): ChatState {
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
  if (user?.side === true) turn.side = true;
  const next = { ...state, turns: [...state.turns, turn] };
  // A side question never awaited a task, so no send settles; Retry asks it again as a side one.
  return turn.side ? next : settled(next);
}

type ApplyEvent = (state: ChatState, event: ApiEvent, threadId: string) => ChatState;

/** The reducer of the abandoned-wake event, by event type. */
export const WAKE_ABANDONED_EVENTS: ReadonlyMap<string, ApplyEvent> = new Map([
  [TYPE_WAKE_ABANDONED, applyWakeAbandoned],
]);
