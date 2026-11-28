import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { ApiError, HTTP_FORBIDDEN, isUnauthorized } from '../api';
import type { AdminApi, ListStatus, PendingUser } from './adminApi';

export type Load =
  { phase: 'loading' } | { phase: 'error' } | { phase: 'ready'; users: PendingUser[] };
export type Verb = 'approveUser' | 'rejectUser';
type Focus = { list: ListStatus; index: number; n: number };
type SetLoad = (update: Load | ((l: Load) => Load)) => void;
type Fail = (error: unknown) => boolean;
type Lists = ReturnType<typeof usePeopleLists>;

const SELF_MESSAGE = 'You cannot decide your own account.';
const FAILED_MESSAGE = 'That did not work. Try again.';

/** Handles 401/403; true when the error was consumed. */
export function useFail(onUnauthorized: () => void, onForbidden: () => void) {
  return useCallback(
    (error: unknown): boolean => {
      if (isUnauthorized(error)) onUnauthorized();
      else if (error instanceof ApiError && error.status === HTTP_FORBIDDEN) onForbidden();
      else return false;
      return true;
    },
    [onUnauthorized, onForbidden],
  );
}

/** Loads the pending and rejected lists. */
export function usePeopleLists(api: AdminApi, fail: Fail) {
  const [pending, setPending] = useState<Load>({ phase: 'loading' });
  const [rejected, setRejected] = useState<Load>({ phase: 'loading' });
  useEffect(() => {
    let live = true;
    const load = (status: ListStatus, set: (l: Load) => void) =>
      api.listUsers(status).then(
        (users) => live && set({ phase: 'ready', users }),
        (error) => live && !fail(error) && set({ phase: 'error' }),
      );
    void load('pending', setPending);
    void load('rejected', setRejected);
    return () => {
      live = false;
    };
  }, [api, fail]);
  return { pending, rejected, setPending, setRejected };
}

/** Moves focus to the row now at the decided index, else the list heading. */
export function useFocusAfter(root: RefObject<HTMLElement | null>, focus: Focus | null) {
  useEffect(() => {
    if (!focus) return;
    const list = root.current?.querySelector(`[data-list="${focus.list}"]`);
    const rows = list?.querySelectorAll('li');
    const next = rows?.[focus.index]?.querySelector('button');
    const target = next ?? list?.querySelector<HTMLElement>('h3');
    target?.focus();
  }, [root, focus]);
}

const strip =
  (id: string) =>
  (l: Load): Load =>
    l.phase === 'ready' ? { phase: 'ready', users: l.users.filter((u) => u.id !== id) } : l;

const append =
  (user: PendingUser) =>
  (l: Load): Load =>
    l.phase === 'ready' ? { phase: 'ready', users: [...l.users, user] } : l;

/** Moves a decided user between the lists. */
export function applyDecision(
  sets: { pending: SetLoad; rejected: SetLoad },
  list: ListStatus,
  user: PendingUser,
  verb: Verb,
): void {
  sets[list](strip(user.id));
  if (verb === 'rejectUser') sets.rejected(append(user));
}

/** What went wrong with a decision: a sentence, or the account limit the server is at. */
export type Problem = { text: string } | { cap: number };

/** The account limit from a 409 account_cap_reached answer, or null when there is none. */
function capOf(error: ApiError): number | null {
  const max = (error.body as { max_accounts?: unknown } | null)?.max_accounts;
  const atCap = error.reason === 'account_cap_reached';
  return atCap && typeof max === 'number' ? max : null;
}

/** Message for a failed decision. */
export function problemFor(error: unknown): Problem {
  if (error instanceof ApiError) {
    const cap = capOf(error);
    if (cap !== null) return { cap };
  }
  const self = error instanceof ApiError && error.reason === 'cannot_decide_self';
  return { text: self ? SELF_MESSAGE : FAILED_MESSAGE };
}

/** Busy row, announcement, problem and focus request of the decisions. */
export function useDecisionState() {
  const [busy, setBusy] = useState<string | null>(null);
  const [announce, setAnnounce] = useState('');
  const [problem, setProblem] = useState<Problem | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  return { busy, setBusy, announce, setAnnounce, problem, setProblem, focus, setFocus };
}

/** The action that approves or rejects a user. */
export function useDecide(api: AdminApi, lists: Lists, fail: Fail) {
  const s = useDecisionState();
  const sets = { pending: lists.setPending, rejected: lists.setRejected };
  const done = (list: ListStatus, user: PendingUser, verb: Verb, index: number): void => {
    applyDecision(sets, list, user, verb);
    s.setBusy(null);
    s.setAnnounce(`${verb === 'approveUser' ? 'Approved' : 'Rejected'} ${user.username}`);
    s.setFocus((f) => ({ list, index, n: (f?.n ?? 0) + 1 }));
  };
  const decide = (list: ListStatus, user: PendingUser, verb: Verb): void => {
    const source = lists[list];
    if (s.busy || source.phase !== 'ready') return;
    const index = source.users.findIndex((u) => u.id === user.id);
    s.setBusy(user.id);
    s.setProblem(null);
    api[verb](user.id).then(
      () => done(list, user, verb, index),
      (error) => {
        s.setBusy(null);
        if (!fail(error)) s.setProblem(problemFor(error));
      },
    );
  };
  return { focus: s.focus, busy: s.busy, announce: s.announce, problem: s.problem, decide };
}

/** The whole People state: lists, busy row, announcement, problem and focus. */
export function usePeople(api: AdminApi, onUnauthorized: () => void, onForbidden: () => void) {
  const fail = useFail(onUnauthorized, onForbidden);
  const lists = usePeopleLists(api, fail);
  const root = useRef<HTMLElement>(null);
  const { focus, ...actions } = useDecide(api, lists, fail);
  useFocusAfter(root, focus);
  return { root, pending: lists.pending, rejected: lists.rejected, ...actions };
}
