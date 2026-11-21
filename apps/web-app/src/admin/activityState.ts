import { ApiError, HTTP_FORBIDDEN } from '../api';
import type { AccountDecision, DecisionsPage } from './adminApi';

export const FORBIDDEN_TEXT = 'You need admin access.';

/** Message of a failed load: the 403 text, else a generic one with Retry. */
export function errorText(error: unknown): string {
  const forbidden = error instanceof ApiError && error.status === HTTP_FORBIDDEN;
  return forbidden ? FORBIDDEN_TEXT : "Couldn't load decisions.";
}

/** What the Activity section renders, plus its two actions. */
export interface ActivityState {
  rows: AccountDecision[];
  loading: boolean;
  error: string;
  forbidden: boolean;
  empty: boolean;
  more: boolean;
  announce: string;
  retry: () => void;
  showOlder: () => void;
}

/** Raw load state kept by the reducer. */
export interface ActivityData {
  rows: AccountDecision[];
  next: string | null;
  loading: boolean;
  error: unknown;
  loaded: boolean;
  announce: string;
}

/** Events the reducer understands. */
export type ActivityAction =
  | { type: 'start' }
  | { type: 'page'; page: DecisionsPage; older: boolean }
  | { type: 'fail'; error: unknown };

export const INITIAL: ActivityData = {
  rows: [],
  next: null,
  loading: true,
  error: null,
  loaded: false,
  announce: '',
};

/**
 * Pure merge/error reducer: a page appends to the rows; a failure keeps rows already loaded.
 * @param state - the current data.
 * @param action - what happened.
 * @returns the next data.
 */
export function reduce(state: ActivityData, action: ActivityAction): ActivityData {
  switch (action.type) {
    case 'start':
      return { ...state, loading: true, error: null };
    case 'fail':
      return { ...state, loading: false, error: action.error };
    case 'page': {
      const added = action.page.decisions.length;
      return {
        rows: [...state.rows, ...action.page.decisions],
        next: action.page.nextCursor,
        loading: false,
        error: null,
        loaded: true,
        announce: action.older ? `Added ${String(added)} decisions.` : '',
      };
    }
  }
}

/**
 * Derives the render state from the raw data.
 * @param d - the reducer data.
 * @returns everything except the actions.
 */
export function view(d: ActivityData): Omit<ActivityState, 'retry' | 'showOlder'> {
  const failed = d.error !== null;
  return {
    rows: d.rows,
    loading: d.loading,
    error: failed ? errorText(d.error) : '',
    forbidden: failed && errorText(d.error) === FORBIDDEN_TEXT,
    empty: d.loaded && d.rows.length === 0 && !failed,
    more: d.next !== null && !failed,
    announce: d.announce,
  };
}
