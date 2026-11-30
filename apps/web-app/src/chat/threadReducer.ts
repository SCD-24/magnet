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

/** Actions accepted by threadReducer: the chat's, plus fetched history pages. */
export type ThreadAction =
  | ChatSignalAction
  /**
   * A fetched page applied in the given order in one render: the latest page (its openTasks
   * first, then its events) or a reconnect catch-up. Items already applied change nothing.
   */
  | { type: 'page'; events: ThreadItem[]; threadId: string }
  /** An older page (Load previous): the thread is rebuilt from every logged item in id order. */
  | { type: 'prepend'; events: ThreadItem[]; threadId: string };

type EventAction = Extract<ChatAction, { type: 'event' }>;

/**
 * Local actions a rebuild replays. Clock actions (alive, touch, taskPhase) and the sub-agents
 * notice are not replayed: their fields are carried over instead. 'phase' is replayed so a
 * Retry of a stalled turn finds it stalled.
 */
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

/** True when the action changed a field other than `seen` (an unrelated stream event does not). */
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

/** The journal's actions by the logged item they follow (null: before every item). */
function byAnchor(journal: JournalEntry[]): Map<string | null, ChatSignalAction[]> {
  const due = new Map<string | null, ChatSignalAction[]>();
  journal.forEach(({ action, after }) => due.set(after, [...(due.get(after) ?? []), action]));
  return due;
}

function replayLocal(state: ChatState, actions: ChatSignalAction[] = []): ChatState {
  return actions.reduce(chatWithSubAgents, state);
}

/** A fresh state from every logged item in id order, each local action after its item. */
function rebuild(log: ThreadItem[], journal: JournalEntry[], threadId: string): ChatState {
  const due = byAnchor(journal);
  return log.reduce(
    (state, event) => replayLocal(applyItems(state, [event], threadId), due.get(event.id)),
    replayLocal(initialChatState, due.get(null)),
  );
}

/** The entries of the pending tasks, each from the first source that has one. */
function pick<T>(ids: string[], ...sources: (Record<string, T> | undefined)[]) {
  const entries = ids.flatMap((id) => {
    const value = sources.map((source) => source?.[id]).find((found) => found !== undefined);
    return value === undefined ? [] : [[id, value] as const];
  });
  return Object.fromEntries(entries) as Record<string, T>;
}

/**
 * What a rebuild keeps from the live state: the clocks (alive frames and timers are not
 * replayed, and an older page must not restart them) and the sub-agent signals (a changed
 * counter would reload the list).
 */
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

/**
 * The conversation reducer over a paged history: stream items and pages apply as they come, and
 * an older page rebuilds the thread from every logged item in id order, so once every page is
 * loaded the turns, pending tasks and extras equal a full in-order load. Local actions (sends,
 * failed sends, retries, stops, the stall) are replayed after the item they followed; clocks
 * and sub-agent signals carry over.
 * @param state - current state.
 * @param action - a chat action, a page or an older page.
 * @returns the next state.
 */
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
