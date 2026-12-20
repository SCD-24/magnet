import type { Dispatch } from 'react';
import { isUnauthorized, type ThreadItem } from '../api';
import { catchUpPages, olderPage, openLatest, type WalkArgs } from './historyPages';
import { singleFlight } from './singleFlight';
import { TYPE_MESSAGE_RECEIVED } from './userTurns';
import type { ThreadAction } from './threadReducer';

export type HistoryStatus = 'idle' | 'loading' | 'error';

export interface PreviousView {
  hasPrevious: boolean;
  status: HistoryStatus;
}

export const NO_PREVIOUS: PreviousView = { hasPrevious: false, status: 'idle' };

export interface SessionArgs extends WalkArgs {
  dispatch: Dispatch<ThreadAction>;
  onUnauthorized: () => void;
  refreshApprovals: () => void;
  setHistory: Dispatch<HistoryStatus>;
  setPrevious: Dispatch<PreviousView>;
  target?: string;
}

interface Session {
  args: SessionArgs;
  known: Set<string>;
  prevBefore: string | null;
  opened: boolean;
  catchUpDue: boolean;
  older: boolean;
  run: number;
}

export interface HistorySession {
  open: () => void;
  catchUp: () => void;
  loadPrevious: () => void;
  loadToMessage: () => Promise<boolean>;
}

function remember(s: Session, items: ThreadItem[]): void {
  items.forEach((item) => s.known.add(item.id));
}

function showPrevious(s: Session, status: HistoryStatus): void {
  s.args.setPrevious({ hasPrevious: s.prevBefore !== null, status });
}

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
  if (s.prevBefore !== null) s.prevBefore = page.prevBefore;
  dispatch({ type: 'prepend', events: [...page.tasks, ...page.events], threadId });
  showPrevious(s, 'idle');
  return page.events;
}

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

async function reachTarget(s: Session, target: string): Promise<void> {
  while (!s.known.has(target) && s.prevBefore !== null && s.args.isActive()) {
    if (!(await previous(s))) return;
  }
}

async function reachMessage(s: Session): Promise<boolean> {
  while (s.prevBefore !== null && s.args.isActive()) {
    const page = await previous(s);
    if (!page) return false;
    if (page.some((item) => item.type === TYPE_MESSAGE_RECEIVED)) return true;
  }
  return s.args.isActive();
}

async function catchUp(s: Session): Promise<void> {
  if (!s.opened) {
    s.catchUpDue = true;
    return;
  }
  s.args.refreshApprovals();
  const gap = await catchUpPages(s.args, (id) => s.known.has(id)).catch((error: unknown) => {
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
