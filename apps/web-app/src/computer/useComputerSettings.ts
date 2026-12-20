import { useCallback, useEffect, useReducer, useRef } from 'react';
import { COMPUTER_SIZE_REFUSALS, ComputerSettings } from '@magnet/api-contract';
import { ApiError, isUnauthorized } from '../api';
import type { ComputerApi } from '../computerApi';
import { useMounted } from '../useMounted';
import { sizeChanged, sizeInvalid, storedSize, type SizeDraft } from './sizeRange';

const HTTP_CONFLICT = 409;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_REQUEST = 400;

export interface PlacementDraft extends SizeDraft {
  isolated: boolean;
  shared_enabled: boolean;
  root_enabled: boolean;
}

type Phase = 'idle' | 'loading' | 'ready' | 'error' | 'absent';

interface State {
  phase: Phase;
  saved: ComputerSettings | null;
  draft: PlacementDraft;
  saving: boolean;
  saveFailed: boolean;
  justSaved: boolean;
  conflicted: boolean;
  sizeRefusal: string | null;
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

function afterSave(previous: ComputerSettings | null, answer: ComputerSettings): ComputerSettings {
  if (!previous) return answer;
  return {
    ...answer,
    programs_running: previous.programs_running,
    agents_on_vm: previous.agents_on_vm,
  };
}

function mergeRead(state: State, read: ComputerSettings): State {
  return { ...state, saved: read };
}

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

export interface ComputerSettingsOptions {
  api: ComputerApi;
  agentId: string;
  enabled: boolean;
  onUnauthorized?: (() => void) | undefined;
}

export interface ComputerSettingsControl {
  phase: Phase;
  draft: PlacementDraft;
  saved: ComputerSettings | null;
  dirty: boolean;
  saving: boolean;
  saveFailed: boolean;
  conflicted: boolean;
  sizeRefusal: string | null;
  stepUpRequired: boolean;
  invalid: boolean;
  justSaved: boolean;
  edit: (change: Partial<PlacementDraft>) => void;
  cancel: () => void;
  save: () => void;
  retry: () => void;
  refresh: () => void;
}

function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === HTTP_NOT_FOUND;
}

function conflictSettings(error: unknown): ComputerSettings | null {
  if (!(error instanceof ApiError) || error.status !== HTTP_CONFLICT) return null;
  const body = error.body as { settings?: unknown } | null;
  const parsed = ComputerSettings.safeParse(body?.settings);
  return parsed.success ? parsed.data : null;
}

type Dispatch = (action: Action) => void;
type Latest = { current: { options: ComputerSettingsOptions; state: State } };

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

function isDirty({ saved, draft }: State): boolean {
  if (saved === null) return false;
  if (draft.isolated !== saved.isolated || draft.root_enabled !== saved.root_enabled) return true;
  return (
    draft.isolated && (draft.shared_enabled !== saved.shared_enabled || sizeChanged(saved, draft))
  );
}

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
