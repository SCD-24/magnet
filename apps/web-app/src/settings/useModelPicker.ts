import type { ListModelsResponse, SetAgentModelRequest } from '@magnet/api-contract';
import { useEffect, useRef, useState } from 'react';
import { ApiError, type Agent, type Api } from '../api';
import { classifySaveError } from '../modelsApi';
import { usePatchState } from './usePatchState';

const STALE = 'This agent was changed elsewhere. Showing its current model.';
const SAVE_FAILED = 'Could not save the model. Try again.';
const UNREAD = "Saved, but couldn't reload the agent. Refresh to see the latest.";
const EVAL_TEXT = {
  eval_required:
    'This model needs a passing evaluation before it can be used. Your previous model is still active.',
  eval_failed: 'This model failed evaluation for this agent. Your previous model is still active.',
};

/** Model options as returned by the catalogue. */
export type ModelOptions = ListModelsResponse['models'];

/** Pin fields of an agent. */
export type Pinned = Pick<Agent, 'model_provider' | 'model_id' | 'version'>;

/**
 * Encodes a pin as a select value; empty means not pinned.
 * @param provider - provider id or empty.
 * @param model - model id or empty.
 * @returns the select value.
 */
export function pinValue(provider?: string | null, model?: string | null): string {
  return provider && model ? JSON.stringify([provider, model]) : '';
}

/** What useModels returns. */
export interface ModelCatalog {
  models: ModelOptions | null;
  failed: boolean;
  retry: () => void;
}

/**
 * Loads the model catalogue once on mount; retry reloads it.
 * @param api - backend client.
 * @param onUnauthorized - called when the session ended.
 * @returns the catalogue state.
 */
export function useModels(api: Api, onUnauthorized: () => void): ModelCatalog {
  const [state, patch] = usePatchState<{ models: ModelOptions | null; failed: boolean }>({
    models: null,
    failed: false,
  });
  const [attempt, setAttempt] = useState(0);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  useEffect(() => {
    let live = true;
    patch({ failed: false });
    api
      .listModels()
      .then((res) => live && patch({ models: res.models }))
      .catch((error: unknown) => {
        if (!live) return;
        if (error instanceof ApiError && error.code === 'unauthorized') unauthorized.current();
        patch({ failed: true });
      });
    return () => {
      live = false;
    };
  }, [api, attempt, patch]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}

interface EditorState {
  saved: string;
  version: number | null;
  draft: string;
  saving: boolean;
  status: string;
  error: string;
  /** True only while the error comes from the evaluation gate (422). */
  invalid: boolean;
}

type Patch = (change: Partial<EditorState>) => void;

function seed(agent: Pinned): Pick<EditorState, 'saved' | 'draft' | 'version'> {
  const value = pinValue(agent.model_provider, agent.model_id);
  return { saved: value, draft: value, version: agent.version ?? null };
}

/** What useModelEditor returns. */
export interface ModelEditor extends EditorState {
  choose: (value: string) => void;
  save: () => void;
}

function toRequest(draft: string, version: number): SetAgentModelRequest {
  const [provider, model] = draft === '' ? ['', ''] : (JSON.parse(draft) as [string, string]);
  return { provider, model, expected_version: version };
}

interface SaveDeps {
  api: Api;
  agentId: string;
  patch: Patch;
  onUnauthorized: () => void;
  onApplied: (next: Pinned) => void;
}

/** Seeds the editor from a saved agent and reports it upward. */
function applySaved(next: Pinned, patch: Patch, onApplied: (next: Pinned) => void): void {
  const text = next.model_id === null ? 'Model unpinned.' : 'Model saved.';
  patch({ ...seed(next), status: text });
  onApplied(next);
}

/** Sends the draft with the saved version and applies the outcome. */
function saveDraft(deps: SaveDeps, state: EditorState): void {
  const { api, agentId, patch, onApplied } = deps;
  if (state.version === null || state.saving) return;
  patch({ saving: true, status: '', error: '', invalid: false });
  api
    .setAgentModel(agentId, toRequest(state.draft, state.version))
    .then((next) => applySaved(next, patch, onApplied))
    .catch((error: unknown) => failSave(deps, error, state))
    .finally(() => patch({ saving: false }));
}

/**
 * Reseeds a clean editor (no unsaved edit, not saving) when the agent arrives at a newer version,
 * e.g. after a refresh. An editor with unsaved edits keeps them; its later save recovers via 409.
 */
function useReseed(agent: Pinned, state: EditorState, patch: Patch): void {
  const { model_provider: provider, model_id: model, version } = agent;
  const clean = state.draft === state.saved && !state.saving;
  useEffect(() => {
    if (!clean || version === undefined || version === null) return;
    if (state.version !== null && version <= state.version) return;
    const next = { model_provider: provider, model_id: model, version };
    patch(seed(next));
  }, [clean, provider, model, version, state.version, patch]);
}

/**
 * Holds the pin draft and saves it with optimistic versioning.
 * @param api - backend client.
 * @param agent - agent being edited (seeds the state).
 * @param onUnauthorized - called when the session ended.
 * @param onApplied - called with the agent's pin after a save or a stale conflict.
 * @returns editor state and actions.
 */
export function useModelEditor(
  api: Api,
  agent: Agent & { id: string },
  onUnauthorized: () => void,
  onApplied: (next: Pinned) => void,
): ModelEditor {
  const [state, patch] = usePatchState<EditorState>({
    ...seed(agent),
    saving: false,
    status: '',
    error: '',
    invalid: false,
  });
  useReseed(agent, state, patch);
  const deps = { api, agentId: agent.id, patch, onUnauthorized, onApplied };
  const save = (): void => saveDraft(deps, state);
  const choose = (draft: string): void => patch({ draft, status: '', error: '', invalid: false });
  return { ...state, choose, save };
}

/** The draft as a pin, at the version the editor last knew (a later save recovers via 409). */
function committedPin(state: EditorState): Pinned {
  const pair = state.draft === '' ? [null, null] : (JSON.parse(state.draft) as string[]);
  const [provider, model] = pair;
  return { model_provider: provider ?? null, model_id: model ?? null, version: state.version };
}

/**
 * Refetches the agent after a committed save whose read-back failed (502).
 * On failure the committed draft stays the saved pin and the version is left as it was.
 */
function reloadAgent(deps: SaveDeps, state: EditorState): Promise<void> {
  const { api, agentId, patch, onApplied, onUnauthorized } = deps;
  const failed = (error: unknown): void => {
    if (error instanceof ApiError && error.code === 'unauthorized') return onUnauthorized();
    // The pin did commit: keep it above the editor so it survives an agent switch.
    onApplied(committedPin(state));
    patch({ saved: state.draft, status: UNREAD, error: '', invalid: false });
  };
  return api.getAgent(agentId).then((next) => applySaved(next, patch, onApplied), failed);
}

/** Presents a failed save by kind; only a 502 read-back failure triggers a refetch. */
function failSave(deps: SaveDeps, error: unknown, state: EditorState): void | Promise<void> {
  const { patch, onApplied, onUnauthorized } = deps;
  const result = classifySaveError(error);
  if (result.kind === 'unread') return reloadAgent(deps, state);
  if (result.kind === 'stale') {
    onApplied(result.agent);
    return patch({ ...seed(result.agent), status: STALE });
  }
  if (result.kind === 'eval') {
    return patch({ draft: state.saved, error: EVAL_TEXT[result.code], invalid: true });
  }
  if (error instanceof ApiError && error.code === 'unauthorized') return onUnauthorized();
  patch({ error: SAVE_FAILED, invalid: false });
}
