import type { AgentChatLink } from './AgentMessageCard';

export type AwayKind = 'fork' | 'rewind';

export const MAX_AWAY_NOTICES = 3;
export const UNTITLED_CHAT = 'New chat';

export interface AwayOutcome {
  kind: AwayKind;
  failed: boolean;
  title: string;
  source: string;
  link: AgentChatLink;
  partial?: boolean;
}

export interface AwayNotice extends AwayOutcome {
  id: number;
}

export interface AwayState {
  notices: readonly AwayNotice[];
  announcement: string;
}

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

export function titleOrNew(title: string): string {
  return title === '' ? UNTITLED_CHAT : title;
}

export function headline(notice: AwayOutcome): string {
  if (!notice.failed) return `${quoted(titleOrNew(notice.title))} is ready.`;
  const what = notice.source === '' ? 'this chat' : quoted(notice.source);
  return `Couldn\u2019t ${VERB[notice.kind]} ${what}.`;
}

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

export function publishAway(outcome: AwayOutcome): void {
  if (!covered && outcome.link.threadId === openThread) return;
  nextId += 1;
  const notices = [{ ...outcome, id: nextId }, ...state.notices].slice(0, MAX_AWAY_NOTICES);
  set({ notices, announcement: spoken(outcome) });
}

export function dismissAway(id: number): void {
  if (!state.notices.some((notice) => notice.id === id)) return;
  set({ notices: state.notices.filter((notice) => notice.id !== id), announcement: '' });
}

export function markOpenChat(threadId: string): void {
  openThread = threadId;
  if (threadId === '') return;
  const rest = state.notices.filter((notice) => notice.link.threadId !== threadId);
  if (rest.length !== state.notices.length) set({ ...state, notices: rest, announcement: '' });
}

export function setChatCovered(value: boolean): void {
  covered = value;
  if (!value) markOpenChat(openThread);
}

export function watching(isOpen: () => boolean): boolean {
  return isOpen() && !covered;
}

export function getAway(): AwayState {
  return state;
}

export function subscribeAway(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetAway(): void {
  nextId = 0;
  openThread = '';
  covered = false;
  set(EMPTY);
}
