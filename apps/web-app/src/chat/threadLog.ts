import type { ThreadItem } from '../api';
import { initialChatState, type ChatState } from './chatState';
import type { ChatSignalAction } from './subAgentSignals';

/** A local action a rebuild re-applies, after the logged item it followed (null: none yet). */
export interface JournalEntry {
  action: ChatSignalAction;
  after: string | null;
}

/** A conversation's state plus what a prepend rebuilds it from. */
export interface ThreadState extends ChatState {
  /**
   * Thread items applied, ascending by id, each id once: every history item, and every stream
   * item that changed more than `seen`.
   */
  log: ThreadItem[];
  /** Local actions (sends, retries, stops, the stall) that changed the state, in order. */
  journal: JournalEntry[];
}

/** Empty conversation with nothing logged. */
export const initialThreadState: ThreadState = { ...initialChatState, log: [], journal: [] };

function byId(a: ThreadItem, b: ThreadItem): number {
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * The log with the items it does not have yet, ascending by id (the logged copy of an id wins).
 * @param log - the current log.
 * @param items - items to add, in any order.
 * @returns the same log when nothing is new.
 */
export function mergeLog(log: ThreadItem[], items: ThreadItem[]): ThreadItem[] {
  const known = new Set(log.map((item) => item.id));
  const added = new Map<string, ThreadItem>();
  items.forEach((item) => {
    if (!known.has(item.id) && !added.has(item.id)) added.set(item.id, item);
  });
  return added.size === 0 ? log : [...log, ...added.values()].sort(byId);
}

/** Id of the newest logged item, or null while nothing is logged. */
export function newestLogged(log: ThreadItem[]): string | null {
  return log.at(-1)?.id ?? null;
}

/**
 * True when the item is logged (loaded from history, or applied from the stream): a reconnect
 * walks older pages until it reaches one.
 * @param state - current state.
 * @param id - a thread item id.
 */
export function isLogged(state: ThreadState, id: string): boolean {
  return state.log.some((item) => item.id === id);
}

/**
 * The journal with the entries made before anything was logged placed after `id`: actions taken
 * while the first page loaded stay after the older history a prepend brings.
 * @param journal - the journal.
 * @param id - newest id of the first prepended page.
 */
export function placeUnanchored(journal: JournalEntry[], id: string | null): JournalEntry[] {
  if (id === null || journal.every((entry) => entry.after !== null)) return journal;
  return journal.map((entry) => (entry.after === null ? { ...entry, after: id } : entry));
}
