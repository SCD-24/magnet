import type { ListModelsResponse, SetAgentModelRequest } from '@magnet/api-contract';
import { useEffect, useRef, useState } from 'react';
import { isUnauthorized, type Agent, type Api } from '../api';
import { classifySaveError } from '../modelsApi';
import { isIncomplete } from './modelPin';
import { usePatchState } from './usePatchState';

const STALE = 'This agent was changed elsewhere. Showing its current model.';
const SAVE_FAILED = 'Could not save the model. Try again.';
const UNREAD = "Saved, but couldn't reload the agent. Refresh to see the latest.";
const UNAVAILABLE = 'That model is no longer available for your account. Choose another model.';

export type ModelOptions = ListModelsResponse['models'];

export type Pinned = Pick<Agent, 'model_provider' | 'model_id' | 'version'>;

export function pinValue(provider?: string | null, model?: string | null): string {
  return provider && model ? JSON.stringify([provider, model]) : '';
}

export interface ModelCatalog {
  models: ModelOptions | null;
  failed: boolean;
  degraded: boolean;
  retry: () => void;
}

type CatalogData = Pick<ModelCatalog, 'models' | 'failed' | 'degraded'>;

function fetchCatalog(
  api: Api,
  patch: (change: Partial<CatalogData>) => void,
  isLive: () => boolean,
  unauthorized: { current: () => void },
): void {
  patch({ failed: false });
  api
    .listModels()
    .then((res) => isLive() && patch({ models: res.models, degraded: res.degraded === true }))
    .catch((error: unknown) => {
      if (!isLive()) return;
      if (isUnauthorized(error)) unauthorized.current();
      patch({ failed: true });
    });
}

export function useModels(api: Api, onUnauthorized: () => void): ModelCatalog {
  const [state, patch] = usePatchState<CatalogData>({
    models: null,
    failed: false,
    degraded: false,
  });
  const [attempt, setAttempt] = useState(0);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  useEffect(() => {
    let live = true;
    fetchCatalog(api, patch, () => live, unauthorized);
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
  invalid: boolean;
}

type Patch = (change: Partial<EditorState>) => void;

function seed(agent: Pinned): Pick<EditorState, 'saved' | 'draft' | 'version'> {
  const value = pinValue(agent.model_provider, agent.model_id);
  return { saved: value, draft: value, version: agent.version ?? null };
}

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

function applySaved(next: Pinned, patch: Patch, onApplied: (next: Pinned) => void): void {
  const text = next.model_id === null ? 'Model unpinned.' : 'Model saved.';
  patch({ ...seed(next), status: text });
  onApplied(next);
}

function saveDraft(deps: SaveDeps, state: EditorState): void {
  const { api, agentId, patch, onApplied } = deps;
  if (state.version === null || state.saving || isIncomplete(state.draft)) return;
  patch({ saving: true, status: '', error: '', invalid: false });
  api
    .setAgentModel(agentId, toRequest(state.draft, state.version))
    .then((next) => applySaved(next, patch, onApplied))
    .catch((error: unknown) => failSave(deps, error, state))
    .finally(() => patch({ saving: false }));
}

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
  return { ...state, ...editorActions(deps, state) };
}

function editorActions(deps: SaveDeps, state: EditorState) {
  const { patch } = deps;
  const save = (): void => saveDraft(deps, state);
  const choose = (draft: string): void => patch({ draft, status: '', error: '', invalid: false });
  return { choose, save };
}

function committedPin(state: EditorState): Pinned {
  const pair = state.draft === '' ? [null, null] : (JSON.parse(state.draft) as string[]);
  const [provider, model] = pair;
  return { model_provider: provider ?? null, model_id: model ?? null, version: state.version };
}

function reloadAgent(deps: SaveDeps, state: EditorState): Promise<void> {
  const { api, agentId, patch, onApplied, onUnauthorized } = deps;
  const failed = (error: unknown): void => {
    if (isUnauthorized(error)) return onUnauthorized();
    onApplied(committedPin(state));
    patch({ saved: state.draft, status: UNREAD, error: '', invalid: false });
  };
  return api.getAgent(agentId).then((next) => applySaved(next, patch, onApplied), failed);
}

function failSave(deps: SaveDeps, error: unknown, state: EditorState): void | Promise<void> {
  const { patch, onApplied, onUnauthorized } = deps;
  const result = classifySaveError(error);
  if (result.kind === 'unread') return reloadAgent(deps, state);
  if (result.kind === 'stale') {
    onApplied(result.agent);
    return patch({ ...seed(result.agent), status: STALE });
  }
  if (result.kind === 'unavailable') {
    return patch({ draft: state.saved, error: UNAVAILABLE, invalid: true });
  }
  if (isUnauthorized(error)) return onUnauthorized();
  patch({ error: SAVE_FAILED, invalid: false });
}
