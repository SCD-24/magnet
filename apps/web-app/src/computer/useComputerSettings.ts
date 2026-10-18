import { useCallback, useEffect, useReducer, useRef } from 'react';
import { ComputerSettings } from '@magnet/api-contract';
import { ApiError } from '../api';
import type { ComputerApi } from '../computerApi';

const HTTP_CONFLICT = 409;
const HTTP_NOT_FOUND = 404;

/** What the user can change: where the computer runs and whether it can use the Shared files. */
export interface PlacementDraft {
  isolated: boolean;
  shared_enabled: boolean;
}

/** `absent` means the server has no settings for this agent (404): the block shows nothing. */
type Phase = 'idle' | 'loading' | 'ready' | 'error' | 'absent';

interface State {
  phase: Phase;
  /** The settings as last loaded or saved; null until the first load. */
  saved: ComputerSettings | null;
  draft: PlacementDraft;
  saving: boolean;
  /** The last save failed for a reason a retry may fix. */
  saveFailed: boolean;
  /** True after a save, until the next edit. */
  justSaved: boolean;
  /** Another window saved first and its settings were adopted, until the next edit or save. */
  conflicted: boolean;
}

type Action =
  | { type: 'loading' }
  | { type: 'loaded'; settings: ComputerSettings }
  | { type: 'loadFailed' }
  | { type: 'loadAbsent' }
  | { type: 'edit'; change: Partial<PlacementDraft> }
  | { type: 'cancel' }
  | { type: 'saving' }
  | { type: 'saved'; settings: ComputerSettings }
  | { type: 'saveFailed' }
  | { type: 'conflict'; settings: ComputerSettings };

const INITIAL: State = {
  phase: 'idle',
  saved: null,
  draft: { isolated: false, shared_enabled: false },
  saving: false,
  saveFailed: false,
  justSaved: false,
  conflicted: false,
};

function draftOf(settings: ComputerSettings): PlacementDraft {
  return { isolated: settings.isolated, shared_enabled: settings.shared_enabled };
}

/** State right after settings arrived from the server (a load, a save or a conflict). */
function adopt(state: State, settings: ComputerSettings): State {
  return {
    ...state,
    phase: 'ready',
    saved: settings,
    draft: draftOf(settings),
    saving: false,
    saveFailed: false,
    justSaved: false,
    conflicted: false,
  };
}

function reduceSave(state: State, action: Action): State {
  switch (action.type) {
    case 'saving':
      return { ...state, saving: true, saveFailed: false, justSaved: false, conflicted: false };
    case 'saved':
      return { ...adopt(state, action.settings), justSaved: true };
    case 'saveFailed':
      return { ...state, saving: false, saveFailed: true };
    case 'conflict':
      return { ...adopt(state, action.settings), conflicted: true };
    default:
      return state;
  }
}

function reduceDraft(state: State, action: Action): State {
  switch (action.type) {
    case 'edit':
      return {
        ...state,
        draft: { ...state.draft, ...action.change },
        saveFailed: false,
        justSaved: false,
        conflicted: false,
      };
    case 'cancel':
      return state.saved
        ? { ...state, draft: draftOf(state.saved), saveFailed: false, justSaved: false }
        : state;
    default:
      return reduceSave(state, action);
  }
}

function reduce(state: State, action: Action): State {
  switch (action.type) {
    case 'loading':
      return { ...state, phase: 'loading' };
    case 'loaded':
      return adopt(state, action.settings);
    case 'loadFailed':
      return { ...state, phase: 'error' };
    case 'loadAbsent':
      return { ...state, phase: 'absent' };
    default:
      return reduceDraft(state, action);
  }
}

/** Options of {@link useComputerSettings}. */
export interface ComputerSettingsOptions {
  api: ComputerApi;
  agentId: string;
  /** Load only while true: the Computer tab is open. */
  enabled: boolean;
  onUnauthorized?: (() => void) | undefined;
}

/** Result of {@link useComputerSettings}. */
export interface ComputerSettingsControl {
  /** `idle` before the first load, then `loading`, `ready`, `error` or `absent` (404). */
  phase: Phase;
  draft: PlacementDraft;
  /** The settings as last loaded or saved; null until the first load. */
  saved: ComputerSettings | null;
  /** True when the draft differs from the saved settings. */
  dirty: boolean;
  saving: boolean;
  /** The last save failed and can be retried. */
  saveFailed: boolean;
  /** Another window changed the settings first; their settings are now the clean state. */
  conflicted: boolean;
  /** True right after a successful save, until the next edit. */
  justSaved: boolean;
  /** Changes the draft. Ignored while saving. */
  edit: (change: Partial<PlacementDraft>) => void;
  /** Restores the loaded values. Ignored while saving. */
  cancel: () => void;
  /** Saves the draft guarded by the version last seen. */
  save: () => void;
  /** Reads the settings again after a failed load. */
  retry: () => void;
}

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === HTTP_NOT_FOUND;
}

/** The settings a 409 carries in its body, or null when it carries none usable. */
function conflictSettings(error: unknown): ComputerSettings | null {
  if (!(error instanceof ApiError) || error.status !== HTTP_CONFLICT) return null;
  const body = error.body as { settings?: unknown } | null;
  const parsed = ComputerSettings.safeParse(body?.settings);
  return parsed.success ? parsed.data : null;
}

type Dispatch = (action: Action) => void;
type Latest = { current: { options: ComputerSettingsOptions; state: State } };

function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/** Reads the settings from the server; skipped results after unmount. */
function useLoad(
  options: ComputerSettingsOptions,
  state: State,
  dispatch: Dispatch,
  latest: Latest,
) {
  const { api, agentId, enabled } = options;
  const mounted = useMounted();
  const load = useCallback((): void => {
    dispatch({ type: 'loading' });
    api
      .getComputerSettings(agentId)
      .then((settings) => mounted.current && dispatch({ type: 'loaded', settings }))
      .catch((error: unknown) => {
        if (!mounted.current) return;
        if (isUnauthorized(error)) latest.current.options.onUnauthorized?.();
        dispatch({ type: isNotFound(error) ? 'loadAbsent' : 'loadFailed' });
      });
  }, [api, agentId, dispatch, latest, mounted]);
  const started = state.phase !== 'idle';
  useEffect(() => {
    if (enabled && !started) load();
  }, [enabled, started, load]);
  return load;
}

/** Saves the draft with the version seen; a 409 adopts the settings it carries as the clean state. */
function useSave(dispatch: Dispatch, latest: Latest) {
  return useCallback(() => {
    const { state: now, options: opts } = latest.current;
    if (now.saving || !now.saved) return;
    dispatch({ type: 'saving' });
    opts.api
      .putComputerSettings(opts.agentId, {
        isolated: now.draft.isolated,
        shared_enabled: now.draft.shared_enabled,
        expected_version: now.saved.version,
      })
      .then((settings) => dispatch({ type: 'saved', settings }))
      .catch((error: unknown) => {
        if (isUnauthorized(error)) opts.onUnauthorized?.();
        const stored = conflictSettings(error);
        if (stored) dispatch({ type: 'conflict', settings: stored });
        else dispatch({ type: 'saveFailed' });
      });
  }, [dispatch, latest]);
}

/**
 * The checkbox only exists under "Its own computer", so under "Shared computer" its hidden value
 * is not a change on its own.
 */
function isDirty({ saved, draft }: State): boolean {
  if (saved === null) return false;
  if (draft.isolated !== saved.isolated) return true;
  return draft.isolated && draft.shared_enabled !== saved.shared_enabled;
}

function derive(state: State) {
  return {
    phase: state.phase,
    draft: state.draft,
    saved: state.saved,
    dirty: isDirty(state),
    saving: state.saving,
    saveFailed: state.saveFailed,
    conflicted: state.conflicted,
    justSaved: state.justSaved,
  };
}

/**
 * Loads and saves one agent's computer placement. It reads once when enabled, keeps a draft apart
 * from the stored settings, saves with the version it saw, and on a 409 adopts the settings the
 * other window stored as the new clean state. The caller keys the hook's component by agent, so
 * switching agent starts over.
 * @param options - api, agent, whether to load and the sign-out callback.
 * @returns the draft, status flags and actions.
 */
export function useComputerSettings(options: ComputerSettingsOptions): ComputerSettingsControl {
  const [state, dispatch] = useReducer(reduce, INITIAL);
  const latest = useRef({ options, state });
  latest.current = { options, state };
  const load = useLoad(options, state, dispatch, latest);
  const save = useSave(dispatch, latest);

  const edit = useCallback((change: Partial<PlacementDraft>) => {
    if (!latest.current.state.saving) dispatch({ type: 'edit', change });
  }, []);

  const cancel = useCallback(() => {
    if (!latest.current.state.saving) dispatch({ type: 'cancel' });
  }, []);

  return { ...derive(state), edit, cancel, save, retry: load };
}
