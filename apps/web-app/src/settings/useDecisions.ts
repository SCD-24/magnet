import type {
  DecisionModel,
  DecisionProvider,
  ModelRouting,
  ModelTier,
} from '@magnet/api-contract';
import { useCallback, useEffect, useRef } from 'react';
import { ApiError, isUnauthorized, type Api } from '../api';
import { bodyOf, draftOf, sameDraft, type RoutingDraft } from './routingDraft';
import { usePatchState } from './usePatchState';

const HTTP_CONFLICT = 409;
const CONFLICT =
  'Decision settings were changed elsewhere and have been reloaded. Please review them and save again.';
const SAVE_FAILED = 'Could not save decision settings. Try again.';
const NOT_OFFERED = 'A chosen model is no longer available. Choose another and save again.';
const KEY_REJECTED = 'TypeSafe rejected that key. Check it and try again.';
const KEY_FAILED = 'Could not update the TypeSafe key. Try again.';

/** What the section loads: the routing, the decision providers and the decision models. */
export interface DecisionsData {
  routing: ModelRouting;
  providers: DecisionProvider[];
  deciders: DecisionModel[];
}

interface State {
  data: DecisionsData | null;
  loadFailed: boolean;
  draft: RoutingDraft;
  saving: boolean;
  keyBusy: boolean;
  status: string;
  error: string;
  keyError: string;
}

const INITIAL: State = {
  data: null,
  loadFailed: false,
  draft: { tiers: {}, decider: '', allowStronger: false },
  ...{ saving: false, keyBusy: false },
  ...{ status: '', error: '', keyError: '' },
};

type Patch = (change: Partial<State>) => void;

interface Deps {
  api: Api;
  patch: Patch;
  state: { current: State };
  unauthorized: { current: () => void };
  /** Reloads everything; `reseed` replaces the draft even when it has unsaved edits. */
  reload: (reseed: boolean) => Promise<boolean>;
}

async function fetchAll(api: Api): Promise<DecisionsData> {
  const [routing, providers, deciders] = await Promise.all([
    api.getModelRouting(),
    api.listDecisionProviders(),
    api.listDecisionModels(),
  ]);
  return { routing, providers: providers.providers, deciders: deciders.models };
}

/** The new state after a load; a draft with unsaved edits survives unless `reseed`. */
function loaded(current: State, data: DecisionsData, reseed: boolean): Partial<State> {
  const old = current.data;
  const clean = old === null || sameDraft(current.draft, draftOf(old.routing));
  const draft = reseed || clean ? draftOf(data.routing) : current.draft;
  return { data, draft, loadFailed: false };
}

function useReload(api: Api, patch: Patch, deps: Pick<Deps, 'state' | 'unauthorized'>) {
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return useCallback(
    (reseed: boolean): Promise<boolean> =>
      fetchAll(api).then(
        (data) => {
          if (live.current) patch(loaded(deps.state.current, data, reseed));
          return true;
        },
        (error: unknown) => {
          if (live.current && isUnauthorized(error)) deps.unauthorized.current();
          if (live.current) patch({ loadFailed: true });
          return false;
        },
      ),
    [api, patch, deps.state, deps.unauthorized],
  );
}

function failSave(deps: Deps, error: unknown): Promise<unknown> | void {
  const { patch } = deps;
  if (isUnauthorized(error)) return deps.unauthorized.current();
  if (error instanceof ApiError && error.status === HTTP_CONFLICT) {
    return deps.reload(true).then(() => patch({ error: CONFLICT }));
  }
  const reason = error instanceof ApiError ? error.reason : '';
  const notOffered = reason === 'tier_not_available' || reason === 'decider_not_available';
  patch({ error: notOffered ? NOT_OFFERED : SAVE_FAILED });
}

async function save(deps: Deps): Promise<void> {
  const { api, patch } = deps;
  const { data, draft, saving } = deps.state.current;
  if (!data || saving) return;
  patch({ saving: true, status: '', error: '' });
  try {
    const routing = await api.putModelRouting(bodyOf(draft, data.routing.version));
    const saved = { data: { ...data, routing }, draft: draftOf(routing) };
    patch({ ...saved, status: 'Decision settings saved.' });
  } catch (error) {
    await failSave(deps, error);
  } finally {
    patch({ saving: false });
  }
}

function failKey(deps: Deps, error: unknown): false {
  if (isUnauthorized(error)) {
    deps.unauthorized.current();
    return false;
  }
  const rejected = error instanceof ApiError && error.reason === 'invalid_api_key';
  deps.patch({ keyError: rejected ? KEY_REJECTED : KEY_FAILED });
  return false;
}

/** Runs a TypeSafe key change, then reloads so statuses and lists follow it. */
async function changeKey(deps: Deps, run: () => Promise<unknown>, done: string): Promise<boolean> {
  const { patch } = deps;
  if (deps.state.current.keyBusy) return false;
  patch({ keyBusy: true, keyError: '', status: '' });
  try {
    await run();
    await deps.reload(false);
    patch({ status: done });
    return true;
  } catch (error) {
    return failKey(deps, error);
  } finally {
    patch({ keyBusy: false });
  }
}

/** What useDecisions returns. */
export interface Decisions extends State {
  setTier: (tier: ModelTier, value: string) => void;
  setDecider: (value: string) => void;
  setAllowStronger: (on: boolean) => void;
  save: () => void;
  saveKey: (apiKey: string) => Promise<boolean>;
  removeKey: () => Promise<boolean>;
  retry: () => void;
}

function actions(deps: Deps): Omit<Decisions, keyof State> {
  const { api, patch, state } = deps;
  const edit = (change: Partial<RoutingDraft>): void =>
    patch({ draft: { ...state.current.draft, ...change }, status: '', error: '' });
  return {
    setTier: (tier, value) => edit({ tiers: { ...state.current.draft.tiers, [tier]: value } }),
    setDecider: (decider) => edit({ decider }),
    setAllowStronger: (allowStronger) => edit({ allowStronger }),
    save: () => void save(deps),
    saveKey: (apiKey) => changeKey(deps, () => api.putTypeSafeKey(apiKey), 'TypeSafe key saved.'),
    removeKey: () => changeKey(deps, () => api.deleteTypeSafeKey(), 'TypeSafe key removed.'),
    retry: () => void deps.reload(true),
  };
}

/**
 * Loads the model routing, decision providers and decision models, and edits and saves them.
 * @param api - backend client.
 * @param onUnauthorized - called when the session ended.
 * @returns the state and its actions.
 */
export function useDecisions(api: Api, onUnauthorized: () => void): Decisions {
  const [state, patch] = usePatchState<State>(INITIAL);
  const current = useRef(state);
  current.current = state;
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  const reload = useReload(api, patch, { state: current, unauthorized });
  useEffect(() => {
    void reload(true);
  }, [reload]);
  const deps = { api, patch, state: current, unauthorized, reload };
  return { ...state, ...actions(deps) };
}
