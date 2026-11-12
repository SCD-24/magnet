import type { WebSearchErrorCode } from '@magnet/api-contract';
import { useCallback, useEffect, useRef } from 'react';
import {
  ApiError,
  isUnauthorized,
  type Api,
  type ModelProvider,
  type ModelProviderStatus,
  type WebSearchConnection,
  type WebSearchStatus,
} from '../api';
import type { ModelProviderAuthMode } from '../modelProviderTypes';
import { usePatchState } from './usePatchState';

const UNREACHABLE = "Couldn't reach the model service. Try again.";
/**
 * Error codes with their own text: the web search key routes' codes the UI can meet (a missing
 * provider name or a subscription call cannot come from the Settings row), plus the provider ones.
 */
type ReasonCode =
  | Exclude<WebSearchErrorCode, 'invalid_provider' | 'subscription_not_supported'>
  | 'invalid_code'
  | 'precondition_failed'
  | 'link_expired'
  | 'subscription_unavailable';
const REASON_TEXTS = {
  invalid_api_key: 'That key was rejected. Check it and try again.',
  invalid_body: 'That value was not accepted. Check it and try again.',
  invalid_code: 'That code was rejected. Check it and try again.',
  link_expired: 'This sign-in link expired. Start again.',
  precondition_failed: 'That sign-in method is not stored for this provider. Connect it first.',
  subscription_unavailable: 'Subscription sign-in is not available for this provider.',
  unavailable: UNREACHABLE,
  bad_gateway: UNREACHABLE,
} satisfies Record<ReasonCode, string>;
const REASON_TEXT: Record<string, string | undefined> = REASON_TEXTS;
const FALLBACK = 'Something went wrong. Try again.';

/** Name a key can be stored under: a model provider or the web search key. */
export type ConnectionName = ModelProvider | WebSearchConnection;

const WEB_SEARCH: WebSearchConnection = 'web-search';

/** What useModelProviders returns. */
export interface ModelProviders {
  /** Null until the first load finishes. */
  rows: ModelProviderStatus[] | null;
  /** Inline error text per provider. */
  errors: Partial<Record<ConnectionName, string>>;
  /** Inline error text from subscription sign-in, per provider. */
  subErrors: Partial<Record<ModelProvider, string>>;
  /** Web search state; null until the first load finishes. */
  webSearch: WebSearchStatus | null;
  /** True when the first load failed. */
  loadFailed: boolean;
  status: string;
  /** Result of the last web search key save or removal; kept apart from `status`. */
  webStatus: string;
  busy: boolean;
  /** Provider whose sign-in link was opened and awaits a pasted code. */
  awaiting: ModelProvider | null;
  saveKey: (provider: ModelProvider, apiKey: string) => Promise<boolean>;
  startSubscription: (provider: ModelProvider) => Promise<void>;
  completeSubscription: (provider: ModelProvider, code: string) => Promise<boolean>;
  disconnect: (provider: ModelProvider) => Promise<void>;
  /** Picks the stored credential that serves the provider; true when the backend accepted it. */
  setAuthMode: (provider: ModelProvider, authMode: ModelProviderAuthMode) => Promise<boolean>;
  /** Stores the web search key; true when it was saved. */
  saveWebSearchKey: (apiKey: string) => Promise<boolean>;
  /** Removes the web search key; true when it was removed. */
  removeWebSearchKey: () => Promise<boolean>;
  /** Fetches the list again. */
  retry: () => void;
}

type State = Pick<
  ModelProviders,
  | 'rows'
  | 'webSearch'
  | 'errors'
  | 'subErrors'
  | 'loadFailed'
  | 'status'
  | 'webStatus'
  | 'busy'
  | 'awaiting'
>;
type Patch = (change: Partial<State>) => void;
type Field = 'errors' | 'subErrors';

/**
 * Whether any provider can serve requests right now.
 * @param rows - the loaded rows, or null when the load failed.
 * @returns readiness, or undefined when the rows are unknown.
 */
export function readyFromRows(rows: ModelProviderStatus[] | null): boolean | undefined {
  return rows?.some((row) => row.status === 'active' || row.hasApiKey);
}

function withError(state: State, field: Field, provider: ConnectionName, text: string) {
  const next = { ...state[field], [provider]: text };
  return field === 'errors' ? { errors: next } : { subErrors: next };
}

/**
 * Turns a failure into a fix-it sentence.
 * @param error - the thrown value.
 * @returns text safe to show next to the field.
 */
export function providerErrorText(error: unknown): string {
  const reason = error instanceof ApiError ? error.reason : '';
  return REASON_TEXT[reason] ?? FALLBACK;
}

function useRunner(state: State, patch: Patch, onUnauthorized: () => void) {
  return async (
    provider: ConnectionName,
    call: () => Promise<unknown>,
    done: string,
    field: Field = 'errors',
  ) => {
    patch({ busy: true, status: '', webStatus: '', ...withError(state, field, provider, '') });
    try {
      await call();
      patch(provider === WEB_SEARCH ? { webStatus: done } : { status: done });
      return true;
    } catch (error) {
      if (isUnauthorized(error)) onUnauthorized();
      else patch(withError(state, field, provider, providerErrorText(error)));
      return false;
    } finally {
      patch({ busy: false });
    }
  };
}

/**
 * Loads provider connections and offers connect, subscription and disconnect.
 * @param api - backend client.
 * @param onUnauthorized - called when the session ended.
 * @param onChanged - called after a connect or disconnect with readiness when the rows are known.
 * @returns rows, messages and actions.
 */
export function useModelProviders(
  api: Api,
  onUnauthorized: () => void,
  onChanged: (ready?: boolean) => void,
): ModelProviders {
  const [state, patch] = usePatchState<State>({
    rows: null,
    webSearch: null,
    errors: {},
    subErrors: {},
    loadFailed: false,
    status: '',
    webStatus: '',
    busy: false,
    awaiting: null,
  });
  const reload = useReload(api, patch, onUnauthorized);
  const run = useRunner(state, patch, onUnauthorized);
  const finish = makeFinish(reload, onChanged);
  const keys = keyActions(api, run, finish);
  const search = webSearchActions(api, run, reload);
  const retry = () => void reload();
  return { ...state, ...keys, ...search, ...subscriptionActions(api, run, finish, patch), retry };
}

function makeFinish(
  reload: () => Promise<ModelProviderStatus[] | null | undefined>,
  onChanged: (ready?: boolean) => void,
) {
  return async (ok: boolean): Promise<boolean> => {
    if (!ok) return ok;
    const rows = await reload();
    if (rows !== undefined) onChanged(readyFromRows(rows));
    return ok;
  };
}

function useReload(
  api: Api,
  patch: Patch,
  onUnauthorized: () => void,
): () => Promise<ModelProviderStatus[] | null | undefined> {
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const id = ++latest.current;
    patch({ loadFailed: false });
    try {
      const list = await api.listModelProviders();
      if (id !== latest.current) return undefined;
      const webSearch = list.webSearch ?? { available: false, connected: false, keyHint: null };
      patch({ rows: list.providers, webSearch });
      return list.providers;
    } catch (error) {
      if (id !== latest.current) return undefined;
      if (isUnauthorized(error)) onUnauthorized();
      else patch({ loadFailed: true });
      return null;
    }
  }, [api, onUnauthorized, patch]);
  useEffect(() => void reload(), [reload]);
  return reload;
}

type Run = ReturnType<typeof useRunner>;
type Finish = (ok: boolean) => Promise<boolean>;

function keyActions(api: Api, run: Run, finish: Finish) {
  return {
    saveKey: async (provider: ModelProvider, apiKey: string) => {
      const ok = await run(provider, () => api.putProviderApiKey(provider, apiKey), 'Key saved.');
      return finish(ok);
    },
    disconnect: async (provider: ModelProvider) => {
      await finish(await run(provider, () => api.disconnectProvider(provider), 'Disconnected.'));
    },
    setAuthMode: async (provider: ModelProvider, authMode: ModelProviderAuthMode) => {
      const call = () => api.setAuthMode(provider, authMode);
      return finish(await run(provider, call, 'Sign-in method changed.'));
    },
  };
}

function webSearchActions(
  api: Api,
  run: Run,
  reload: () => Promise<ModelProviderStatus[] | null | undefined>,
) {
  const settle = async (ok: boolean): Promise<boolean> => {
    if (ok) await reload();
    return ok;
  };
  return {
    saveWebSearchKey: async (apiKey: string) => {
      const save = () => api.putProviderApiKey(WEB_SEARCH, apiKey);
      return settle(await run(WEB_SEARCH, save, 'Web search key saved.'));
    },
    removeWebSearchKey: async () => {
      const remove = () => api.disconnectProvider(WEB_SEARCH);
      return settle(await run(WEB_SEARCH, remove, 'Web search key removed.'));
    },
  };
}

function startAction(api: Api, run: Run, patch: Patch) {
  return async (provider: ModelProvider): Promise<void> => {
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    const link = { url: '' };
    const call = async (): Promise<void> => {
      link.url = (await api.startProviderSubscription(provider)).authorizeUrl;
    };
    const ok = await run(provider, call, 'Sign-in opened in a new tab.', 'subErrors');
    if (!ok) return tab?.close();
    if (tab) tab.location.href = link.url;
    else window.open(link.url, '_blank', 'noopener');
    patch({ awaiting: provider });
  };
}

function completeAction(api: Api, run: Run, finish: Finish, patch: Patch) {
  return async (provider: ModelProvider, code: string): Promise<boolean> => {
    const call = async (): Promise<void> => {
      try {
        await api.completeProviderSubscription(provider, code);
      } catch (error) {
        const expired = error instanceof ApiError && error.reason === 'link_expired';
        if (expired) patch({ awaiting: null });
        throw error;
      }
    };
    const ok = await run(provider, call, 'Subscription connected.', 'subErrors');
    if (ok) patch({ awaiting: null });
    return finish(ok);
  };
}

function subscriptionActions(api: Api, run: Run, finish: Finish, patch: Patch) {
  return {
    startSubscription: startAction(api, run, patch),
    completeSubscription: completeAction(api, run, finish, patch),
  };
}
