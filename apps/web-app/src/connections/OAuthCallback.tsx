import { CompleteListedRequest } from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import { listedErrorText, type ConnectionsApi } from './connectionsApi';
import { CONNECTIONS_PATH } from './useConnectionsRoute';

/** Path the providers of listed connectors send the browser back to. */
export const OAUTH_CALLBACK_PATH = '/oauth/callback';

const NOT_FINISHED = 'The sign-in was cancelled or did not finish. Start again from Connections.';
const COMPLETE_FAILED = 'Could not finish connecting the app. Start again from Connections.';

/** How a callback ended: back to Connections, signed out, or a safe failure text. */
type Outcome = { kind: 'done' } | { kind: 'unauthorized' } | { kind: 'failed'; text: string };

/**
 * Reads the provider's `state` and `code` from the address once and strips the query, so neither
 * stays in the address bar or the history. They are never shown or logged.
 * @returns the request body, or null when the provider sent an error or no valid pair.
 */
function takeCallbackParams(): CompleteListedRequest | null {
  const params = new URLSearchParams(window.location.search);
  window.history.replaceState(window.history.state, '', OAUTH_CALLBACK_PATH);
  if (params.has('error')) return null;
  const parsed = CompleteListedRequest.safeParse({
    state: params.get('state') ?? '',
    code: params.get('code') ?? '',
  });
  return parsed.success ? parsed.data : null;
}

/** Posts the callback's state and code; resolves how it ended, never rejects. */
async function completeFromAddress(api: Pick<ConnectionsApi, 'completeListed'>): Promise<Outcome> {
  const body = takeCallbackParams();
  if (body === null) return { kind: 'failed', text: NOT_FINISHED };
  try {
    await api.completeListed(body);
    return { kind: 'done' };
  } catch (error) {
    if (error instanceof ApiError && error.code === 'unauthorized') return { kind: 'unauthorized' };
    return { kind: 'failed', text: listedErrorText(error, COMPLETE_FAILED) };
  }
}

/** Props of OAuthCallback. */
export interface OAuthCallbackProps {
  api: Pick<ConnectionsApi, 'completeListed'>;
  onUnauthorized: () => void;
  /** Goes to the Connections page; called on success and from the failure's back button. */
  onDone: () => void;
}

/**
 * Completes the sign-in once, even when effects run twice (StrictMode): the request is kept in a
 * ref and each effect run only listens to it.
 * @param props - the call and the outcome callbacks.
 * @returns the failure text, empty while working.
 */
function useComplete({ api, onUnauthorized, onDone }: OAuthCallbackProps): string {
  const run = useRef<Promise<Outcome> | null>(null);
  const handlers = useRef({ onUnauthorized, onDone });
  handlers.current = { onUnauthorized, onDone };
  const [failed, setFailed] = useState('');
  useEffect(() => {
    run.current ??= completeFromAddress(api);
    let live = true;
    void run.current.then((outcome) => {
      if (!live) return;
      if (outcome.kind === 'done') handlers.current.onDone();
      else if (outcome.kind === 'unauthorized') handlers.current.onUnauthorized();
      else setFailed(outcome.text);
    });
    return () => {
      live = false;
    };
  }, [api]);
  return failed;
}

/**
 * The page at `/oauth/callback`: posts the provider's state and code with the user's token, then
 * returns to Connections. A failure shows a short safe text and a way back.
 * @param props - the connections client, the expiry callback and the return handler.
 * @returns the page.
 */
export function OAuthCallback(props: OAuthCallbackProps) {
  const failed = useComplete(props);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <div className="files-view system-view">
      <div className="system-column">
        <h1 ref={title} tabIndex={-1} className="files-title">
          Connecting your app
        </h1>
        {failed === '' ? (
          <p role="status">Finishing the sign-in…</p>
        ) : (
          <div className="files-error" role="alert">
            <p>{failed}</p>
            <button type="button" className="button" onClick={props.onDone}>
              Back to connections
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Open state of the OAuth callback page and the return to Connections. */
export interface OAuthCallbackRoute {
  open: boolean;
  /** Replaces the callback address with `/connections` (no history entry) and closes the page. */
  finish: () => void;
}

/**
 * Whether the app is on `/oauth/callback`, kept in step with back and forward.
 * @param enabled - false when there is no signed-in session; the path is then ignored.
 * @returns the open flag and the return control.
 */
export function useOAuthCallbackRoute(enabled: boolean): OAuthCallbackRoute {
  const [at, setAt] = useState(() => window.location.pathname === OAUTH_CALLBACK_PATH);
  useEffect(() => {
    const sync = (): void => setAt(window.location.pathname === OAUTH_CALLBACK_PATH);
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  const finish = useCallback(() => {
    window.history.replaceState({}, '', CONNECTIONS_PATH);
    setAt(false);
  }, []);
  return { open: enabled && at, finish };
}
