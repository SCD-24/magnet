import type { ThreadItem } from '../api';
import { initialChatState, type ChatAction, type ChatState } from './chatState';
import { applyThreadItem } from './sideTurns';
import { chatWithSubAgents, type ChatSignalAction } from './subAgentSignals';
import {
  mergeLog,
  newestLogged,
  placeUnanchored,
  type JournalEntry,
  type ThreadState,
} from './threadLog';

export { initialThreadState, isLogged, type ThreadState } from './threadLog';

export type ThreadAction =
  | ChatSignalAction
  | { type: 'page'; events: ThreadItem[]; threadId: string }
  | { type: 'prepend'; events: ThreadItem[]; threadId: string };

type EventAction = Extract<ChatAction, { type: 'event' }>;

const JOURNALED = new Set<string>([
  'sent',
  'sendFailed',
  'phase',
  'retried',
  'retryFailed',
  'stopping',
  'stillStopping',
  'stopFailed',
]);

function changedBeyondSeen(before: ChatState, after: ChatState): boolean {
  const keys = Object.keys(after) as (keyof ChatState)[];
  return keys.some((key) => key !== 'seen' && after[key] !== before[key]);
}

function applyItems(state: ChatState, items: ThreadItem[], threadId: string): ChatState {
  return items.reduce<ChatState>((acc, event) => applyThreadItem(acc, event, threadId), state);
}

function onPage(state: ThreadState, events: ThreadItem[], threadId: string): ThreadState {
  const next = applyItems(state, events, threadId);
  return { ...next, log: mergeLog(state.log, events), journal: state.journal };
}

function onEvent(state: ThreadState, action: EventAction): ThreadState {
  const next = applyThreadItem(state, action.event, action.threadId);
  if (next === state) return state;
  const logged = changedBeyondSeen(state, next);
  const log = logged ? mergeLog(state.log, [action.event]) : state.log;
  return { ...next, log, journal: state.journal };
}

function onLocal(state: ThreadState, action: ChatSignalAction): ThreadState {
  const next = chatWithSubAgents(state, action);
  if (next === state) return state;
  const entry: JournalEntry = { action, after: newestLogged(state.log) };
  const journal = JOURNALED.has(action.type) ? [...state.journal, entry] : state.journal;
  return { ...next, log: state.log, journal };
}

function byAnchor(journal: JournalEntry[]): Map<string | null, ChatSignalAction[]> {
  const due = new Map<string | null, ChatSignalAction[]>();
  journal.forEach(({ action, after }) => due.set(after, [...(due.get(after) ?? []), action]));
  return due;
}

function replayLocal(state: ChatState, actions: ChatSignalAction[] = []): ChatState {
  return actions.reduce(chatWithSubAgents, state);
}

function rebuild(log: ThreadItem[], journal: JournalEntry[], threadId: string): ChatState {
  const due = byAnchor(journal);
  return log.reduce(
    (state, event) => replayLocal(applyItems(state, [event], threadId), due.get(event.id)),
    replayLocal(initialChatState, due.get(null)),
  );
}

function pick<T>(ids: string[], ...sources: (Record<string, T> | undefined)[]) {
  const entries = ids.flatMap((id) => {
    const value = sources.map((source) => source?.[id]).find((found) => found !== undefined);
    return value === undefined ? [] : [[id, value] as const];
  });
  return Object.fromEntries(entries) as Record<string, T>;
}

function carried(live: ChatState, fresh: ChatState): Partial<ChatState> {
  const ids = fresh.pending;
  return {
    phase: fresh.working ? live.phase : fresh.phase,
    activity: live.activity,
    taskPhase: pick(ids, live.taskPhase, fresh.taskPhase),
    taskActivity: pick(ids, live.taskActivity, fresh.taskActivity),
    ...(live.taskStatus ? { taskStatus: pick(ids, live.taskStatus) } : {}),
    ...(live.subAgents ? { subAgents: { ...fresh.subAgents, ...live.subAgents } } : {}),
  };
}

function onPrepend(state: ThreadState, events: ThreadItem[], threadId: string): ThreadState {
  const log = mergeLog(state.log, events);
  if (log === state.log) return state;
  const journal = placeUnanchored(state.journal, newestLogged(mergeLog([], events)));
  const fresh = rebuild(log, journal, threadId);
  return { ...fresh, ...carried(state, fresh), log, journal };
}

export function threadReducer(state: ThreadState, action: ThreadAction): ThreadState {
  switch (action.type) {
    case 'page':
      return onPage(state, action.events, action.threadId);
    case 'prepend':
      return onPrepend(state, action.events, action.threadId);
    case 'event':
      return onEvent(state, action);
    default:
      return onLocal(state, action);
  }
}
