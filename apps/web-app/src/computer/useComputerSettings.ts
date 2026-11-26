import { useCallback, useEffect, useReducer, useRef } from 'react';
import { COMPUTER_SIZE_REFUSALS, ComputerSettings } from '@magnet/api-contract';
import { ApiError, isUnauthorized } from '../api';
import type { ComputerApi } from '../computerApi';
import { useMounted } from '../useMounted';
import { sizeChanged, sizeInvalid, storedSize, type SizeDraft } from './sizeRange';

const HTTP_CONFLICT = 409;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_REQUEST = 400;

/**
 * What the user can change: where the computer runs, whether it can use the Shared files and, for
 * its own computer, the size (null means the default).
 */
export interface PlacementDraft extends SizeDraft {
  isolated: boolean;
  shared_enabled: boolean;
  /** Whether the agent may run commands as root; offered under both placements. */
  root_enabled: boolean;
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
  /** The size code the server refused the last save with, until the next edit or save. */
  sizeRefusal: string | null;
  /** The last save turned root on and the backend asked for a step-up first. */
  stepUpRequired: boolean;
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
  | { type: 'stepUpRequired' }
  | { type: 'sizeRefused'; code: string }
  | { type: 'conflict'; settings: ComputerSettings };

const INITIAL: State = {
  phase: 'idle',
  saved: null,
  draft: {
    isolated: false,
    shared_enabled: false,
    root_enabled: false,
    vcpus: null,
    mem_mib: null,
    workspace_gib: null,
  },
  saving: false,
  saveFailed: false,
  justSaved: false,
  conflicted: false,
  sizeRefusal: null,
  stepUpRequired: false,
};

function draftOf(settings: ComputerSettings): PlacementDraft {
  return {
    isolated: settings.isolated,
    shared_enabled: settings.shared_enabled,
    root_enabled: settings.root_enabled,
    ...storedSize(settings),
  };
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
    sizeRefusal: null,
    stepUpRequired: false,
  };
}

/**
 * Settings after a save: the live facts (`programs_running`, `agents_on_vm`) only a read carries
 * stay as last read, because the save answer never asks the computer; the rest comes from the answer.
 */
function afterSave(previous: ComputerSettings | null, answer: ComputerSettings): ComputerSettings {
  if (!previous) return answer;
  return {
    ...answer,
    programs_running: previous.programs_running,
    agents_on_vm: previous.agents_on_vm,
  };
}

/**
 * Settings read while the user has unsaved edits or a save is in flight: only the stored facts
 * change, so the draft stays.
 */
function mergeRead(state: State, read: ComputerSettings): State {
  return { ...state, saved: read };
}

/** Whether a read must leave the user's draft and in-flight save alone. */
function holdsDraft(state: State): boolean {
  return state.phase === 'ready' && (state.saving || isDirty(state));
}

const CLEAR_FAILURE = { saveFailed: false, sizeRefusal: null, stepUpRequired: false };

function reduceSave(state: State, action: Action): State {
  switch (action.type) {
    case 'saving':
      return { ...state, saving: true, justSaved: false, conflicted: false, ...CLEAR_FAILURE };
    case 'saved':
      return {
        ...adopt(state, afterSave(state.saved, action.settings)),
        justSaved: true,
      };
    case 'saveFailed':
      return { ...state, saving: false, saveFailed: true };
    case 'stepUpRequired':
      return { ...state, saving: false, stepUpRequired: true };
    case 'sizeRefused':
      return { ...state, saving: false, sizeRefusal: action.code };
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
        ...CLEAR_FAILURE,
        justSaved: false,
        conflicted: false,
      };
    case 'cancel':
      return state.saved
        ? { ...state, draft: draftOf(state.saved), ...CLEAR_FAILURE, justSaved: false }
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
      return holdsDraft(state) ? mergeRead(state, action.settings) : adopt(state, action.settings);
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
  /** The size code the server refused the last save with (such as `size_above_cap`), or null. */
  sizeRefusal: string | null;
  /** The last save turned root on and needs a step-up; the draft stays for after it. */
  stepUpRequired: boolean;
  /** True when the draft size is outside the allowed range, so Save is blocked. */
  invalid: boolean;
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
  /** Reads the settings again in place, keeping the form on screen. */
  refresh: () => void;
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

/** Reads the settings; a silent read keeps the form on screen and only reports a sign-out. */
function useFetch(options: ComputerSettingsOptions, dispatch: Dispatch, latest: Latest) {
  const { api, agentId } = options;
  const mounted = useMounted();
  return useCallback(
    (silent: boolean): void => {
      if (!silent) dispatch({ type: 'loading' });
      api
        .getComputerSettings(agentId)
        .then((settings) => mounted.current && dispatch({ type: 'loaded', settings }))
        .catch((error: unknown) => {
          if (!mounted.current) return;
          if (isUnauthorized(error)) latest.current.options.onUnauthorized?.();
          if (!silent) dispatch({ type: isNotFound(error) ? 'loadAbsent' : 'loadFailed' });
        });
    },
    [api, agentId, dispatch, latest, mounted],
  );
}

/** Loads the settings the first time `enabled` is true; returns a reload and a silent refresh. */
function useLoad(
  options: ComputerSettingsOptions,
  state: State,
  dispatch: Dispatch,
  latest: Latest,
) {
  const fetchSettings = useFetch(options, dispatch, latest);
  const load = useCallback(() => fetchSettings(false), [fetchSettings]);
  const refresh = useCallback(() => fetchSettings(true), [fetchSettings]);
  const started = state.phase !== 'idle';
  useEffect(() => {
    if (options.enabled && !started) load();
  }, [options.enabled, started, load]);
  return { load, refresh };
}

/** The PUT body: the draft, with the saved size kept as is while the draft is Shared computer. */
function saveBody(state: State & { saved: ComputerSettings }) {
  const { draft, saved } = state;
  const size = draft.isolated ? draft : storedSize(saved);
  return {
    isolated: draft.isolated,
    shared_enabled: draft.shared_enabled,
    root_enabled: draft.root_enabled,
    expected_version: saved.version,
    vcpus: size.vcpus,
    mem_mib: size.mem_mib,
    workspace_gib: size.workspace_gib,
  };
}

function isStepUp(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'step_up_required';
}

function isSizeRefusal(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    error.status === HTTP_BAD_REQUEST &&
    (COMPUTER_SIZE_REFUSALS as readonly string[]).includes(error.reason)
  );
}

/** Saves the draft with the version seen; a 409 adopts the settings it carries as the clean state. */
function useSave(dispatch: Dispatch, latest: Latest) {
  return useCallback(() => {
    const { state: now, options: opts } = latest.current;
    if (now.saving || !now.saved || isInvalid(now)) return;
    dispatch({ type: 'saving' });
    opts.api
      .putComputerSettings(opts.agentId, saveBody({ ...now, saved: now.saved }))
      .then((settings) => dispatch({ type: 'saved', settings }))
      .catch((error: unknown) => {
        if (isUnauthorized(error)) opts.onUnauthorized?.();
        const stored = conflictSettings(error);
        if (stored) dispatch({ type: 'conflict', settings: stored });
        else if (isSizeRefusal(error)) dispatch({ type: 'sizeRefused', code: error.reason });
        else if (isStepUp(error)) dispatch({ type: 'stepUpRequired' });
        else dispatch({ type: 'saveFailed' });
      });
  }, [dispatch, latest]);
}

/**
 * The checkbox only exists under "Its own computer", so under "Shared computer" its hidden value
 * is not a change on its own. The root switch shows under both placements, so it always counts.
 */
function isDirty({ saved, draft }: State): boolean {
  if (saved === null) return false;
  if (draft.isolated !== saved.isolated || draft.root_enabled !== saved.root_enabled) return true;
  return (
    draft.isolated && (draft.shared_enabled !== saved.shared_enabled || sizeChanged(saved, draft))
  );
}

/** The size inputs only exist under "Its own computer", so only then can they block a save. */
function isInvalid({ saved, draft }: State): boolean {
  return saved !== null && draft.isolated && sizeInvalid(saved, draft);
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
    sizeRefusal: state.sizeRefusal,
    stepUpRequired: state.stepUpRequired,
    invalid: isInvalid(state),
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
  const { load, refresh } = useLoad(options, state, dispatch, latest);
  const save = useSave(dispatch, latest);

  const edit = useCallback((change: Partial<PlacementDraft>) => {
    if (!latest.current.state.saving) dispatch({ type: 'edit', change });
  }, []);

  const cancel = useCallback(() => {
    if (!latest.current.state.saving) dispatch({ type: 'cancel' });
  }, []);

  return { ...derive(state), edit, cancel, save, retry: load, refresh };
}
