import type { AgentChatLink } from './AgentMessageCard';

/** The command whose result a notice reports. */
export type AwayKind = 'fork' | 'rewind';

/** Most notices shown at once; a newer one pushes the oldest out of view. */
export const MAX_AWAY_NOTICES = 3;
/** Title shown for a chat that has none yet. */
export const UNTITLED_CHAT = 'New chat';

/** What a /fork or /rewind that ended while the user was in another chat tells them. */
export interface AwayOutcome {
  kind: AwayKind;
  /** True when the command failed; `link` then opens the source chat. */
  failed: boolean;
  /** The new chat's title, or the source's when the command failed; empty when it has none. */
  title: string;
  /** The chat the command ran in; empty when it has no title. */
  source: string;
  /** The chat that Open chat opens: the new one, or the source when the command failed. */
  link: AgentChatLink;
  /** True when a /rewind made the fork but could not archive the original, which stays active. */
  partial?: boolean;
}

/** An outcome waiting to be seen, with the id that keys it. */
export interface AwayNotice extends AwayOutcome {
  id: number;
}

/** What the notice bar shows and the live region says. */
export interface AwayState {
  /** Newest first, at most {@link MAX_AWAY_NOTICES}. */
  notices: readonly AwayNotice[];
  /** What the always-present live region says; the latest notice's sentence. */
  announcement: string;
}

/** Said when a rewind made the fork but could not archive the original. */
const STILL_ACTIVE = 'The original is still active.';
const EMPTY: AwayState = { notices: [], announcement: '' };
const VERB = { fork: 'fork', rewind: 'rewind' } as const;
const FROM = { fork: 'forked', rewind: 'rewound' } as const;

let state: AwayState = EMPTY;
let openThread = '';
let covered = false;
let nextId = 0;
const listeners = new Set<() => void>();

function set(next: AwayState): void {
  state = next;
  listeners.forEach((listener) => listener());
}

function quoted(title: string): string {
  return `\u201C${title}\u201D`;
}

/** @returns the title, or the placeholder when the chat has none. */
export function titleOrNew(title: string): string {
  return title === '' ? UNTITLED_CHAT : title;
}

/**
 * The first line of a notice.
 * @param notice - the outcome.
 * @returns e.g. `“Plan” is ready.` or `Couldn’t fork “Plan”.`
 */
export function headline(notice: AwayOutcome): string {
  if (!notice.failed) return `${quoted(titleOrNew(notice.title))} is ready.`;
  const what = notice.source === '' ? 'this chat' : quoted(notice.source);
  return `Couldn\u2019t ${VERB[notice.kind]} ${what}.`;
}

/**
 * The second line of a notice.
 * @param notice - the outcome.
 * @returns the line; empty when a success has no source title to name and nothing else to say.
 */
export function detail(notice: AwayOutcome): string {
  if (notice.failed) return 'Nothing was changed. Open the chat to try again.';
  const from =
    notice.source === ''
      ? ''
      : `${notice.kind === 'fork' ? 'Forked' : 'Rewound'} from ${quoted(notice.source)}.`;
  return [from, notice.partial === true ? STILL_ACTIVE : ''].filter((l) => l !== '').join(' ');
}

function spoken(notice: AwayOutcome): string {
  if (notice.failed) return `${headline(notice)} Nothing was changed.`;
  const from = notice.source === '' ? '' : `, ${FROM[notice.kind]} from ${quoted(notice.source)}`;
  const rest = notice.partial === true ? ` ${STILL_ACTIVE}` : '';
  return `New chat ${quoted(titleOrNew(notice.title))} is ready${from}.${rest}`;
}

/**
 * Shows the outcome of a /fork or /rewind that ended while the user was in another chat. It
 * lasts until dismissed, opened or the chat it names is opened some other way; a page reload
 * clears it.
 * @param outcome - what happened.
 */
export function publishAway(outcome: AwayOutcome): void {
  if (!covered && outcome.link.threadId === openThread) return;
  nextId += 1;
  const notices = [{ ...outcome, id: nextId }, ...state.notices].slice(0, MAX_AWAY_NOTICES);
  set({ notices, announcement: spoken(outcome) });
}

/**
 * Removes one notice.
 * @param id - the notice's id.
 */
export function dismissAway(id: number): void {
  if (!state.notices.some((notice) => notice.id === id)) return;
  // An empty announcement lets the next notice with the same words be spoken again.
  set({ notices: state.notices.filter((notice) => notice.id !== id), announcement: '' });
}

/**
 * Records which chat is open (empty when none is) and removes the notices that name it: the user
 * got there some other way. A notice for the chat that is already open is never shown.
 * @param threadId - the chat that is now open.
 */
export function markOpenChat(threadId: string): void {
  openThread = threadId;
  if (threadId === '') return;
  const rest = state.notices.filter((notice) => notice.link.threadId !== threadId);
  if (rest.length !== state.notices.length) set({ ...state, notices: rest, announcement: '' });
}

/**
 * Records whether a full-page view (Settings, Shared files, Review) covers the chat. When it
 * stops covering it, notices for the chat now in view go.
 * @param value - true while one is open.
 */
export function setChatCovered(value: boolean): void {
  covered = value;
  if (!value) markOpenChat(openThread);
}

/** @returns true when the user is looking at the chat the command ran in. */
export function watching(isOpen: () => boolean): boolean {
  return isOpen() && !covered;
}

/** @returns the current state; synchronous, for useSyncExternalStore. */
export function getAway(): AwayState {
  return state;
}

/**
 * Subscribes to changes.
 * @param listener - called after each change.
 * @returns a function that unsubscribes.
 */
export function subscribeAway(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Clears every notice (on sign-out, so the next user sees none) and keeps the subscribers. */
export function resetAway(): void {
  nextId = 0;
  openThread = '';
  covered = false;
  set(EMPTY);
}
