import { CompleteListedRequest } from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnauthorized } from '../api';
import { listedErrorText, type ConnectionsApi } from './connectionsApi';
import { settingsHref, subscribeAddress } from '../settings/useSettingsRoute';

export const OAUTH_CALLBACK_PATH = '/oauth/callback';

const NOT_FINISHED = 'The sign-in was cancelled or did not finish. Start again from Connections.';
const COMPLETE_FAILED = 'Could not finish connecting the app. Start again from Connections.';

type Outcome = { kind: 'done' } | { kind: 'unauthorized' } | { kind: 'failed'; text: string };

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

async function completeFromAddress(api: Pick<ConnectionsApi, 'completeListed'>): Promise<Outcome> {
  const body = takeCallbackParams();
  if (body === null) return { kind: 'failed', text: NOT_FINISHED };
  try {
    await api.completeListed(body);
    return { kind: 'done' };
  } catch (error) {
    if (isUnauthorized(error)) return { kind: 'unauthorized' };
    return { kind: 'failed', text: listedErrorText(error, COMPLETE_FAILED) };
  }
}

export interface OAuthCallbackProps {
  api: Pick<ConnectionsApi, 'completeListed'>;
  onUnauthorized: () => void;
  onDone: () => void;
}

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

export interface OAuthCallbackRoute {
  open: boolean;
  finish: () => void;
}

export function useOAuthCallbackRoute(enabled: boolean): OAuthCallbackRoute {
  const [at, setAt] = useState(() => window.location.pathname === OAUTH_CALLBACK_PATH);
  useEffect(() => {
    return subscribeAddress(() => setAt(window.location.pathname === OAUTH_CALLBACK_PATH));
  }, []);
  const finish = useCallback(() => {
    window.history.replaceState({}, '', settingsHref('connections'));
    setAt(false);
  }, []);
  return { open: enabled && at, finish };
}
