import { useCallback, useEffect } from 'react';
import { ApiError, type Api } from '../api';
import { validatePrefs, fromPrefs, toPrefs, type PrefsErrors, type PrefsForm } from './prefs';
import { usePatchState } from './usePatchState';

const LOADING = 'Loading notification settings…';
const LOAD_FAILED = 'Could not load notification settings.';
const SAVE_FAILED = 'Could not save notification settings. Try again.';
const NOT_FOUND = 'That agent was not found.';
const REJECTED = 'The server rejected these settings. Check the fields above and try again.';

interface EditorState {
  form: PrefsForm | null;
  errors: PrefsErrors;
  status: string;
  saving: boolean;
}

type Patch = (change: Partial<EditorState>) => void;

/** What usePrefsEditor returns. */
export interface PrefsEditor extends EditorState {
  edit: (change: Partial<PrefsForm>) => void;
  save: () => void;
}

function report(error: unknown, onUnauthorized: () => void, patch: Patch, fallback: string): void {
  const code = error instanceof ApiError ? error.code : 'unknown';
  if (code === 'unauthorized') return onUnauthorized();
  if (code === 'validation') return patch({ errors: { form: REJECTED }, status: '' });
  patch({ status: code === 'not_found' ? NOT_FOUND : fallback });
}

function useLoad(api: Api, agentId: string, onUnauthorized: () => void, patch: Patch): void {
  useEffect(() => {
    let live = true;
    api
      .getNotificationPrefs(agentId)
      .then((prefs) => live && patch({ form: fromPrefs(prefs), status: '' }))
      .catch((error: unknown) => live && report(error, onUnauthorized, patch, LOAD_FAILED));
    return () => {
      live = false;
    };
  }, [api, agentId, onUnauthorized, patch]);
}

function useSave(api: Api, agentId: string, onUnauthorized: () => void, patch: Patch) {
  return useCallback(
    (form: PrefsForm) => {
      const errors = validatePrefs(form);
      patch({ errors, status: '' });
      if (Object.keys(errors).length > 0) return;
      patch({ saving: true, status: 'Saving…' });
      api
        .putNotificationPrefs(agentId, toPrefs(form))
        .then((prefs) => patch({ form: fromPrefs(prefs), status: 'Saved.' }))
        .catch((error: unknown) => report(error, onUnauthorized, patch, SAVE_FAILED))
        .finally(() => patch({ saving: false }));
    },
    [api, agentId, onUnauthorized, patch],
  );
}

/**
 * Loads and saves the notification prefs of one agent.
 * @param api - backend client.
 * @param agentId - agent being edited.
 * @param onUnauthorized - called when the session ended.
 * @returns form state and actions.
 */
export function usePrefsEditor(api: Api, agentId: string, onUnauthorized: () => void): PrefsEditor {
  const [state, patch] = usePatchState<EditorState>({
    form: null,
    errors: {},
    status: LOADING,
    saving: false,
  });
  useLoad(api, agentId, onUnauthorized, patch);
  const persist = useSave(api, agentId, onUnauthorized, patch);
  const { form } = state;
  const edit = (change: Partial<PrefsForm>): void => {
    if (form && !state.saving) patch({ form: { ...form, ...change } });
  };
  return { ...state, edit, save: () => form && !state.saving && persist(form) };
}
