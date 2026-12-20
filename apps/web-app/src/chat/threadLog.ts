import type { ThreadItem } from '../api';
import { initialChatState, type ChatState } from './chatState';
import type { ChatSignalAction } from './subAgentSignals';

export interface JournalEntry {
  action: ChatSignalAction;
  after: string | null;
}

export interface ThreadState extends ChatState {
  log: ThreadItem[];
  journal: JournalEntry[];
}

export const initialThreadState: ThreadState = { ...initialChatState, log: [], journal: [] };

function byId(a: ThreadItem, b: ThreadItem): number {
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export function mergeLog(log: ThreadItem[], items: ThreadItem[]): ThreadItem[] {
  const known = new Set(log.map((item) => item.id));
  const added = new Map<string, ThreadItem>();
  items.forEach((item) => {
    if (!known.has(item.id) && !added.has(item.id)) added.set(item.id, item);
  });
  return added.size === 0 ? log : [...log, ...added.values()].sort(byId);
}

export function newestLogged(log: ThreadItem[]): string | null {
  return log.at(-1)?.id ?? null;
}

export function isLogged(state: ThreadState, id: string): boolean {
  return state.log.some((item) => item.id === id);
}

export function placeUnanchored(journal: JournalEntry[], id: string | null): JournalEntry[] {
  if (id === null || journal.every((entry) => entry.after !== null)) return journal;
  return journal.map((entry) => (entry.after === null ? { ...entry, after: id } : entry));
}
