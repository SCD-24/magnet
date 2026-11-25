import type { Dispatch } from 'react';
import { isUnauthorized, type ThreadItem } from '../api';
import { catchUpPages, olderPage, openLatest, type WalkArgs } from './historyPages';
import { singleFlight } from './singleFlight';
import { TYPE_MESSAGE_RECEIVED } from './userTurns';
import type { ThreadAction } from './threadReducer';

/** Loading state of a reopened thread's history, or of its older pages. */
export type HistoryStatus = 'idle' | 'loading' | 'error';

/** Whether older history is left to load, and how its last load went. */
export interface PreviousView {
  /** True while older history exists beyond what is shown. */
  hasPrevious: boolean;
  /** 'loading' while older pages load; 'error' when the last load failed (shown messages stay). */
  status: HistoryStatus;
}

/** Nothing older to load, nothing loading. */
export const NO_PREVIOUS: PreviousView = { hasPrevious: false, status: 'idle' };

/** What a history session reads and reports through. */
export interface SessionArgs extends WalkArgs {
  dispatch: Dispatch<ThreadAction>;
  onUnauthorized: () => void;
  refreshApprovals: () => void;
  setHistory: Dispatch<HistoryStatus>;
  setPrevious: Dispatch<PreviousView>;
  /** Message a deep link opens at: older pages load until it is shown or the start is reached. */
  target?: string;
}

/** One thread's history while its conversation is open. */
interface Session {
  args: SessionArgs;
  /** Ids loaded from history pages: the reconnect's overlap test (stream items and open tasks never). */
  known: Set<string>;
  /** Cursor of the page before the oldest loaded one; null once the start is loaded. */
  prevBefore: string | null;
  /** True once the window loaded (always for a new thread). */
  opened: boolean;
  /** A reconnect came before the window loaded: catch up once it has. */
  catchUpDue: boolean;
  /** An older page is loading. */
  older: boolean;
  /** Counts window loads: only the latest may report its status. */
  run: number;
}

/** The history actions of a session. */
export interface HistorySession {
  /** Loads the window (open and Retry). */
  open: () => void;
  /** Fetches what the stream missed while it was away. */
  catchUp: () => void;
  /** Loads the next older page (Load previous and its Retry). */
  loadPrevious: () => void;
  /**
   * Loads older pages until one holds a user message or the start is loaded (a failure card's
   * Retry when its message is older than the shown history); false when a load failed or none
   * could start.
   */
  loadToMessage: () => Promise<boolean>;
}

function remember(s: Session, items: ThreadItem[]): void {
  items.forEach((item) => s.known.add(item.id));
}

function showPrevious(s: Session, status: HistoryStatus): void {
  s.args.setPrevious({ hasPrevious: s.prevBefore !== null, status });
}

/** Signs out on 401 (while still active); true when the error should show. */
function shows(s: Session, error: unknown): boolean {
  if (!isUnauthorized(error)) return true;
  if (s.args.isActive()) s.args.onUnauthorized();
  return false;
}

async function loadOlder(s: Session, cursor: string): Promise<ThreadItem[] | null> {
  const { dispatch, threadId } = s.args;
  const page = await olderPage(s.args, cursor);
  if (!page) return null;
  remember(s, page.events);
  // A catch-up that reached the start meanwhile already loaded everything.
  if (s.prevBefore !== null) s.prevBefore = page.prevBefore;
  dispatch({ type: 'prepend', events: [...page.tasks, ...page.events], threadId });
  showPrevious(s, 'idle');
  return page.events;
}

/** Loads the next older page unless one is loading or none is left; its items once shown. */
async function previous(s: Session): Promise<ThreadItem[] | null> {
  const cursor = s.prevBefore;
  if (s.older || !s.opened || cursor === null) return null;
  s.older = true;
  showPrevious(s, 'loading');
  try {
    return await loadOlder(s, cursor);
  } catch (error: unknown) {
    if (s.args.isActive()) showPrevious(s, shows(s, error) ? 'error' : 'idle');
    return null;
  } finally {
    s.older = false;
  }
}

/** Deep link: older pages until the target is loaded, the start is reached, or a load fails. */
async function reachTarget(s: Session, target: string): Promise<void> {
  while (!s.known.has(target) && s.prevBefore !== null && s.args.isActive()) {
    if (!(await previous(s))) return;
  }
}

/** Older pages until one holds a user message; true once one is loaded or the start is. */
async function reachMessage(s: Session): Promise<boolean> {
  while (s.prevBefore !== null && s.args.isActive()) {
    const page = await previous(s);
    if (!page) return false;
    if (page.some((item) => item.type === TYPE_MESSAGE_RECEIVED)) return true;
  }
  return s.args.isActive();
}

/**
 * Fetches what the stream missed. The gap's ended tasks are not applied: a task that ends in the
 * gap began in loaded history or was an open task of the window, so it is applied already.
 */
async function catchUp(s: Session): Promise<void> {
  if (!s.opened) {
    s.catchUpDue = true;
    return;
  }
  s.args.refreshApprovals();
  const gap = await catchUpPages(s.args, (id) => s.known.has(id)).catch((error: unknown) => {
    // A failed walk applies nothing, so the next one still walks back to known history.
    shows(s, error);
    return null;
  });
  if (!gap) return;
  remember(s, gap.events);
  if (gap.prevBefore === null) s.prevBefore = null;
  s.args.dispatch({ type: 'page', events: gap.events, threadId: s.args.threadId });
  if (gap.prevBefore === null) showPrevious(s, s.older ? 'loading' : 'idle');
}

async function open(s: Session, run: number, again: () => void): Promise<void> {
  const { dispatch, threadId, refreshApprovals, setHistory } = s.args;
  refreshApprovals();
  const loaded = await openLatest(s.args);
  if (!loaded || run !== s.run) return;
  remember(s, loaded.events);
  if (!s.opened) s.prevBefore = loaded.prevBefore;
  s.opened = true;
  dispatch({ type: 'page', events: loaded.shown, threadId });
  setHistory('idle');
  showPrevious(s, 'idle');
  if (s.catchUpDue) again();
  s.catchUpDue = false;
  if (s.args.target !== undefined) await reachTarget(s, s.args.target);
}

/**
 * The history of one open thread: its window, the reconnect catch-up and the older pages. Every
 * fetch result is dropped once `args.isActive()` is false (the conversation closed or restarted).
 * @param args - backend, thread, dispatch, status setters and the deep-link target.
 * @param resumed - false for a new thread: nothing to load.
 * @returns the session's actions.
 */
export function historySession(args: SessionArgs, resumed: boolean): HistorySession {
  const s: Session = {
    ...{ args, known: new Set<string>(), prevBefore: null, opened: !resumed },
    ...{ catchUpDue: false, older: false, run: 0 },
  };
  const again = singleFlight(() => catchUp(s), args.isActive);
  const start = (): void => {
    s.run += 1;
    const run = s.run;
    open(s, run, again).catch((error: unknown) => {
      if (shows(s, error) && args.isActive() && run === s.run) args.setHistory('error');
    });
  };
  const loadToMessage = (): Promise<boolean> => reachMessage(s);
  return { open: start, catchUp: again, loadPrevious: () => void previous(s), loadToMessage };
}
