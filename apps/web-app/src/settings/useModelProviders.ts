import { useCallback, useEffect, useRef } from 'react';
import { ApiError, type Api, type ModelProvider, type ModelProviderStatus } from '../api';
import { usePatchState } from './usePatchState';

const UNREACHABLE = "Couldn't reach the model service. Try again.";
const REASON_TEXT: Record<string, string> = {
  invalid_api_key: 'That key was rejected. Check it and try again.',
  invalid_body: 'That value was not accepted. Check it and try again.',
  invalid_code: 'That code was rejected. Check it and try again.',
  link_expired: 'This sign-in link expired. Start again.',
  subscription_unavailable: 'Subscription sign-in is not available for this provider.',
  unavailable: UNREACHABLE,
  bad_gateway: UNREACHABLE,
};
const FALLBACK = 'Something went wrong. Try again.';

/** What useModelProviders returns. */
export interface ModelProviders {
  /** Null until the first load finishes. */
  rows: ModelProviderStatus[] | null;
  /** Inline error text per provider. */
  errors: Partial<Record<ModelProvider, string>>;
  /** Inline error text from subscription sign-in, per provider. */
  subErrors: Partial<Record<ModelProvider, string>>;
  /** True when the first load failed. */
  loadFailed: boolean;
  status: string;
  busy: boolean;
  /** Provider whose sign-in link was opened and awaits a pasted code. */
  awaiting: ModelProvider | null;
  saveKey: (provider: ModelProvider, apiKey: string) => Promise<boolean>;
  startSubscription: (provider: ModelProvider) => Promise<void>;
  completeSubscription: (provider: ModelProvider, code: string) => Promise<boolean>;
  disconnect: (provider: ModelProvider) => Promise<void>;
  /** Fetches the list again. */
  retry: () => void;
}

type State = Pick<
  ModelProviders,
  'rows' | 'errors' | 'subErrors' | 'loadFailed' | 'status' | 'busy' | 'awaiting'
>;
type Patch = (change: Partial<State>) => void;
type Field = 'errors' | 'subErrors';

/**
 * Whether any provider can serve requests right now.
 * @param rows - the loaded rows, or null when the load failed.
 * @returns readiness, or undefined when the rows are unknown.
 */
export function readyFromRows(rows: ModelProviderStatus[] | null): boolean | undefined {
  return rows?.some((row) => row.connected && row.status === 'active');
}

function withError(state: State, field: Field, provider: ModelProvider, text: string) {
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

function isExpired(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'unauthorized';
}

function useRunner(state: State, patch: Patch, onUnauthorized: () => void) {
  return async (
    provider: ModelProvider,
    call: () => Promise<unknown>,
    done: string,
    field: Field = 'errors',
  ) => {
    patch({ busy: true, status: '', ...withError(state, field, provider, '') });
    try {
      await call();
      patch({ status: done });
      return true;
    } catch (error) {
      if (isExpired(error)) onUnauthorized();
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
    errors: {},
    subErrors: {},
    loadFailed: false,
    status: '',
    busy: false,
    awaiting: null,
  });
  const reload = useReload(api, patch, onUnauthorized);
  const run = useRunner(state, patch, onUnauthorized);
  const finish = makeFinish(reload, onChanged);
  const keys = keyActions(api, run, finish);
  const retry = () => void reload();
  return { ...state, ...keys, ...subscriptionActions(api, run, finish, patch), retry };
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
      const rows = (await api.listModelProviders()).providers;
      if (id !== latest.current) return undefined;
      patch({ rows });
      return rows;
    } catch (error) {
      if (id !== latest.current) return undefined;
      if (isExpired(error)) onUnauthorized();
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
