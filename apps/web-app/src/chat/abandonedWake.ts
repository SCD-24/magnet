import type { ApiEvent } from '../api';
import type { ChatState, Turn } from './chatTypes';
import { lastThreadUser } from './turnHelpers';

export const TYPE_WAKE_ABANDONED = 'agent_wake.event_abandoned';

const CODE_MISSING_VERSION = 'missing_active_version';
const CODE_SOURCE_MISSING = 'source_missing';

export const SOURCE_MISSING_TEXT =
  'A message held while the room was paused was no longer there, so an agent was not woken for it.';

const USER_EVENT_PREFIX = 'user-event-';

function text(payload: Record<string, unknown>, key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function userTurnOf(turns: Turn[], eventId: string): Turn | undefined {
  const own = turns.find((turn) => turn.id === USER_EVENT_PREFIX + eventId);
  return own ?? lastThreadUser(turns);
}

function settled(state: ChatState): ChatState {
  const awaiting = Math.max(0, state.awaiting - 1);
  const working = state.pending.length > 0 || awaiting > 0;
  return { ...state, awaiting, working, phase: working ? state.phase : 'thinking' };
}

function sourceMissing(state: ChatState, id: string): ChatState {
  const turn: Turn = { id, role: 'note', text: SOURCE_MISSING_TEXT, reason: CODE_SOURCE_MISSING };
  return { ...state, turns: [...state.turns, turn] };
}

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
  return turn.side ? next : settled(next);
}

type ApplyEvent = (state: ChatState, event: ApiEvent, threadId: string) => ChatState;

export const WAKE_ABANDONED_EVENTS: ReadonlyMap<string, ApplyEvent> = new Map([
  [TYPE_WAKE_ABANDONED, applyWakeAbandoned],
]);
