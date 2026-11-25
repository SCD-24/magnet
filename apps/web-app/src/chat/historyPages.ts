import type { Api, HistoryPage, ThreadItem } from '../api';
import { mergeLog } from './threadLog';

/** What the page walks need: the backend, the thread, and whether the caller still wants it. */
export interface WalkArgs {
  api: Api;
  threadId: string;
  /** False once the conversation closed or its history restarted: the walk stops, unapplied. */
  isActive: () => boolean;
}

/** Items a walk fetched, ascending by id, and the cursor of the page before the oldest of them. */
export interface Walked {
  events: ThreadItem[];
  /** Send as `before` for the next older page; null at the start of the thread. */
  prevBefore: string | null;
  /**
   * The fetched pages' endedTasks: task.created events, older than their page, of tasks that end
   * in it. Applied before the pages so a failure or stop finds its task; never known history.
   */
  tasks: ThreadItem[];
}

/** The opened window: its items, then the same with the tasks older than them. */
export interface Opened extends Walked {
  /** The window, its open tasks and its ended tasks, ascending by id: what the thread applies. */
  shown: ThreadItem[];
}

const hasItems = (page: ThreadItem[]): boolean => page.length > 0;

/** The first page of a walk. */
function started(page: HistoryPage): Walked {
  return { events: page.events, prevBefore: page.prevBefore, tasks: page.endedTasks ?? [] };
}

/**
 * Fetches older pages until `done` holds for the last page fetched (or for `start`'s items) or
 * the start of the thread is reached. A page may be empty while older ones exist.
 * @returns everything fetched, or null once the caller is no longer active.
 * @throws the fetch error, or an Error when the server returns the cursor it was asked with.
 */
async function walkBefore(
  a: WalkArgs,
  start: Walked,
  done: (page: ThreadItem[]) => boolean,
): Promise<Walked | null> {
  let walked = start;
  let page = start.events;
  while (!done(page) && walked.prevBefore !== null) {
    const cursor = walked.prevBefore;
    const older = await a.api.getThreadEventsBefore(a.threadId, cursor);
    if (!a.isActive()) return null;
    if (older.prevBefore === cursor) throw new Error('The history cursor did not advance.');
    page = older.events;
    const events = [...older.events, ...walked.events];
    const tasks = [...(older.endedTasks ?? []), ...walked.tasks];
    walked = { events, prevBefore: older.prevBefore, tasks };
  }
  return walked;
}

/**
 * The latest page; while it is empty but older history exists, the older pages down to the
 * first one with items.
 * @param a - backend, thread and liveness.
 * @returns the window, its open tasks first, or null once inactive.
 */
export async function openLatest(a: WalkArgs): Promise<Opened | null> {
  const latest = await a.api.getLatestThreadEvents(a.threadId);
  if (!a.isActive()) return null;
  const walked = await walkBefore(a, started(latest), hasItems);
  if (!walked) return null;
  const shown = mergeLog([], [...latest.openTasks, ...walked.tasks, ...walked.events]);
  return { ...walked, shown };
}

/**
 * What happened while the stream was away: the latest page, then older pages until one holds an
 * item of known history (or the start is reached). Nothing is returned for a failed walk.
 * @param a - backend, thread and liveness.
 * @param known - true for an id already loaded from history.
 * @returns the gap, or null once inactive.
 */
export async function catchUpPages(
  a: WalkArgs,
  known: (id: string) => boolean,
): Promise<Walked | null> {
  const latest = await a.api.getLatestThreadEvents(a.threadId);
  if (!a.isActive()) return null;
  return walkBefore(a, started(latest), (page) => page.some((item) => known(item.id)));
}

/**
 * The next older page with items before `cursor` (skipping empty ones).
 * @param a - backend, thread and liveness.
 * @param cursor - the oldest loaded page's `prevBefore`.
 * @returns the page, or null once inactive.
 */
export function olderPage(a: WalkArgs, cursor: string): Promise<Walked | null> {
  return walkBefore(a, { events: [], prevBefore: cursor, tasks: [] }, hasItems);
}
