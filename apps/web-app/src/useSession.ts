import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { ApiError, type Agent, type Api } from './api';
import type { AuthClient } from './auth';

/** Lifecycle of the signed-in session. */
export type Phase = 'loading' | 'signedOut' | 'ready' | 'error';

/** What the app knows about the session. */
export interface Session {
  phase: Phase;
  agents: Agent[];
  error: string | null;
  username: string;
}

const LOADING: Session = { phase: 'loading', agents: [], error: null, username: '' };
const SIGNED_OUT: Session = { phase: 'signedOut', agents: [], error: null, username: '' };
const NOT_PROVISIONED = 'Your account is not set up yet.';
const LOAD_FAILED = 'Could not load your agents.';

async function fetchAllAgents(api: Api): Promise<Agent[]> {
  const agents: Agent[] = [];
  let pageToken: string | undefined;
  do {
    const page = await api.listAgents({ pageToken });
    agents.push(...page.agents);
    pageToken = page.nextPageToken ?? undefined;
  } while (pageToken);
  return agents;
}

/**
 * Calls getMe once, then lists all agents with the default agent first.
 * @param api - backend client.
 * @returns a ready session.
 */
export async function loadSession(api: Api): Promise<Session> {
  const me = await api.getMe();
  const agents = await fetchAllAgents(api);
  const rank = (agent: Agent): number => Number(agent.id !== me.defaultAgentId);
  const sorted = [...agents].sort((a, b) => rank(a) - rank(b));
  return { phase: 'ready', agents: sorted, error: null, username: me.username };
}

function failed(error: unknown): Session {
  if (error instanceof ApiError && error.code === 'unauthorized') return SIGNED_OUT;
  const notProvisioned = error instanceof ApiError && error.code === 'not_provisioned';
  const message = notProvisioned ? NOT_PROVISIONED : LOAD_FAILED;
  return { phase: 'error', agents: [], error: message, username: '' };
}

function watchAuth(
  auth: AuthClient,
  api: Api,
  signed: MutableRefObject<boolean | null>,
  setSession: (session: Session) => void,
): () => void {
  let alive = true;
  const show = (next: Session): void => {
    if (alive) setSession(next);
  };
  const apply = (token: string | null): void => {
    if (signed.current === (token !== null)) return;
    signed.current = token !== null;
    if (!signed.current) return setSession(SIGNED_OUT);
    setSession(LOADING);
    void loadSession(api).catch(failed).then(show);
  };
  void auth.load().then((token) => alive && apply(token));
  const off = auth.onChange(apply);
  return () => {
    alive = false;
    off();
  };
}

/** The session plus a way to drop to signed-out when the backend rejects the token. */
export interface SessionControl extends Session {
  expire: () => void;
}

/**
 * Tracks sign-in state and loads the user and agents when a token appears.
 * @param auth - auth client.
 * @param api - backend client.
 * @returns the current session and an expire callback.
 */
export function useSession(auth: AuthClient, api: Api): SessionControl {
  const [session, setSession] = useState<Session>(LOADING);
  const signed = useRef<boolean | null>(null);
  const expire = useCallback(() => {
    signed.current = false;
    setSession(SIGNED_OUT);
  }, []);
  useEffect(() => watchAuth(auth, api, signed, setSession), [auth, api]);
  return { ...session, expire };
}
