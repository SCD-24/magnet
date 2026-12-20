import { ApiError, HTTP_FORBIDDEN } from '../api';
import type { AccountDecision, DecisionsPage } from './adminApi';

export const FORBIDDEN_TEXT = 'You need admin access.';

export function errorText(error: unknown): string {
  const forbidden = error instanceof ApiError && error.status === HTTP_FORBIDDEN;
  return forbidden ? FORBIDDEN_TEXT : "Couldn't load decisions.";
}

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

export interface ActivityData {
  rows: AccountDecision[];
  next: string | null;
  loading: boolean;
  error: unknown;
  loaded: boolean;
  announce: string;
}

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
