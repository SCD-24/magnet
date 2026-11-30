import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { ApiError, isUnauthorized, type Agent, type AgentBootstrapStatus, type Api } from './api';
import type { License } from './apiTypes';
import type { AuthClient } from './auth';
import { parseLicense } from './license/licenseModel';
import { savedOver } from './savedAgent';
import { applyServerBuild, resetSkew } from './version/skewState';

/** Lifecycle of the signed-in session. */
export type Phase = 'loading' | 'signedOut' | 'ready' | 'error' | AccountPhase;
/** The account states that stop the app at the status screen. */
export type AccountPhase = 'pending' | 'rejected' | 'suspended';

/** What the app knows about the session. */
export interface Session {
  phase: Phase;
  /** Active agents, the default agent first. */
  agents: Agent[];
  /** Archived agents, listed in the rail's Archived group. */
  archivedAgents: Agent[];
  /** Id of the user's default agent (it cannot be archived); null when unknown. */
  defaultAgentId: string | null;
  error: string | null;
  /** False when no model provider is connected; null when unknown. */
  modelProvidersReady: boolean | null;
  username: string;
  /** Why the user is signed out: never had a session, or it ended; null when not signed out. */
  signedOutReason: SignedOutReason | null;
  /** Outcome of the first-agent bootstrap on the last load; null when unknown. */
  agentBootstrap: AgentBootstrapStatus | null;
  /**
   * Id of the Assistant that was created automatically in this session, so its empty chat can
   * greet the user; null otherwise. Kept across background refreshes.
   */
  firstAgentId: string | null;
  /** True when GET /v1/me says the user is an admin. */
  isAdmin: boolean;
  /** License status from GET /v1/me; null when the server does not report it. */
  license: License | null;
}

/** Cause of the signed-out phase. */
export type SignedOutReason = 'noSession' | 'ended';

const LOADING: Session = {
  phase: 'loading',
  agents: [],
  archivedAgents: [],
  defaultAgentId: null,
  error: null,
  modelProvidersReady: null,
  username: '',
  signedOutReason: null,
  agentBootstrap: null,
  firstAgentId: null,
  isAdmin: false,
  license: null,
};
const SIGNED_OUT: Session = { ...LOADING, phase: 'signedOut', signedOutReason: 'ended' };
const NO_SESSION: Session = { ...LOADING, phase: 'signedOut', signedOutReason: 'noSession' };
const NOT_PROVISIONED = 'Your account is not set up yet.';
const LOAD_FAILED = 'Could not load your agents.';

async function fetchAllAgents(api: Api): Promise<Agent[]> {
  const agents: Agent[] = [];
  let pageToken: string | undefined;
  do {
    const page = await api.listAgents({ pageToken, includeArchived: true });
    agents.push(...page.agents);
    pageToken = page.nextPageToken ?? undefined;
  } while (pageToken);
  return agents;
}

function isArchived(agent: Agent): boolean {
  return agent.status === 'archived';
}

/**
 * Calls getMe once, then lists all agents with the default agent first.
 * @param api - backend client.
 * @returns a ready session.
 */
export async function loadSession(api: Api): Promise<Session> {
  const me = await api.getMe();
  applyServerBuild(me.server);
  const agents = await fetchAllAgents(api);
  const rank = (agent: Agent): number => Number(agent.id !== me.defaultAgentId);
  const sorted = agents.filter((a) => !isArchived(a)).sort((a, b) => rank(a) - rank(b));
  const modelProvidersReady = me.modelProvidersReady ?? null;
  return {
    phase: 'ready',
    agents: sorted,
    archivedAgents: agents.filter(isArchived),
    defaultAgentId: me.defaultAgentId,
    error: null,
    modelProvidersReady,
    username: me.username,
    signedOutReason: null,
    agentBootstrap: me.agentBootstrap ?? null,
    firstAgentId: me.agentBootstrap === 'created' ? me.defaultAgentId : null,
    isAdmin: me.isAdmin === true,
    license: parseLicense(me.license),
  };
}

function failed(error: unknown): Session {
  if (isUnauthorized(error)) return SIGNED_OUT;
  if (error instanceof ApiError && error.code === 'account_pending') {
    return { ...LOADING, phase: 'pending' };
  }
  if (error instanceof ApiError && error.code === 'account_rejected') {
    return { ...LOADING, phase: 'rejected' };
  }
  if (error instanceof ApiError && error.code === 'account_suspended') {
    return { ...LOADING, phase: 'suspended' };
  }
  const notProvisioned = error instanceof ApiError && error.code === 'not_provisioned';
  const message = notProvisioned ? NOT_PROVISIONED : LOAD_FAILED;
  return { ...LOADING, phase: 'error', error: message };
}

/** Resets the version skew and returns the signed-out session: 'noSession' first, 'ended' after. */
function signedOut(first: boolean): Session {
  resetSkew();
  return first ? NO_SESSION : SIGNED_OUT;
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
  /** Applies a token change; the first null is 'noSession', any later null is 'ended'. */
  const apply = (token: string | null): void => {
    const first = signed.current === null;
    if (signed.current === (token !== null)) return;
    signed.current = token !== null;
    if (!signed.current) return setSession(signedOut(first));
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
  /** Re-reads whether a model provider is connected, or applies a value the caller already knows. */
  refreshProviders: (knownReady?: boolean) => void;
  /** Updates one agent's version and model pin in the ready session; unknown ids are ignored. */
  applyAgent: (id: string, pin: AgentPin) => void;
  /** Takes a saved agent into the ready session, keeping its place (see {@link savedOver}). */
  replaceAgent: (agent: Agent) => void;
  /**
   * Reloads the agents in the background and swaps them in only while the session is still ready
   * (never shows loading). A 401 signs out; other errors keep the old list. Always resolves.
   */
  refresh: () => Promise<void>;
  /** Adds a freshly created agent to the ready session (replacing one with the same id). */
  addAgent: (agent: Agent) => void;
  /** Files an agent the server returned under Active or Archived by its status. */
  placeAgent: (agent: Agent) => void;
  /** Drops a permanently deleted agent from the ready session. */
  removeAgent: (id: string) => void;
  /** Records a new default agent in the ready session; the lists keep their order. */
  setDefaultAgentId: (id: string) => void;
  /** Reloads after a failed load: shows loading, then ready or error. No-op outside the error phase. */
  retry: () => void;
  /**
   * Retries creating the first agent, then reloads the session. A 401 signs out; other failures
   * leave the session as it was. Always resolves.
   */
  bootstrap: () => Promise<void>;
}

/** Version and model pin of an agent. */
export type AgentPin = Pick<Agent, 'version' | 'model_provider' | 'model_id'>;

/** `next` with the first-agent greeting target of `previous` kept while that agent still exists. */
function keepFirstAgent(previous: Session, next: Session): Session {
  const kept = next.firstAgentId ?? previous.firstAgentId;
  const exists = kept !== null && next.agents.some((a) => a.id === kept);
  return { ...next, firstAgentId: exists ? kept : null };
}

function useRefresh(
  api: Api,
  expire: () => void,
  setSession: Dispatch<SetStateAction<Session>>,
): () => Promise<void> {
  const alive = useRef(true);
  const latest = useRef(0);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return useCallback(async () => {
    const id = ++latest.current;
    const current = (): boolean => alive.current && id === latest.current;
    try {
      const next = await loadSession(api);
      if (current()) setSession((s) => (s.phase === 'ready' ? keepFirstAgent(s, next) : s));
    } catch (error) {
      if (current() && isUnauthorized(error)) expire();
    }
  }, [api, expire, setSession]);
}

function useAlive(): MutableRefObject<boolean> {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  return alive;
}

function useRetry(
  api: Api,
  signed: MutableRefObject<boolean | null>,
  phase: Phase,
  setSession: Dispatch<SetStateAction<Session>>,
): () => void {
  const alive = useAlive();
  const latest = useRef(0);
  const phaseRef = useRef<Phase>(phase);
  phaseRef.current = phase;
  return useCallback(() => {
    if (phaseRef.current !== 'error') return;
    phaseRef.current = 'loading';
    const id = ++latest.current;
    setSession(LOADING);
    const current = (): boolean =>
      alive.current && id === latest.current && signed.current === true;
    const show = (next: Session): void => {
      if (current()) setSession((s) => (s.phase === 'loading' ? next : s));
    };
    void loadSession(api).catch(failed).then(show);
  }, [api, signed, setSession]);
}

function useBootstrap(
  api: Api,
  expire: () => void,
  refresh: () => Promise<void>,
): () => Promise<void> {
  return useCallback(async () => {
    try {
      await api.bootstrapAgent();
    } catch (error) {
      if (isUnauthorized(error)) return expire();
      return;
    }
    await refresh();
  }, [api, expire, refresh]);
}

function useRefreshProviders(
  api: Api,
  setSession: Dispatch<SetStateAction<Session>>,
): (knownReady?: boolean) => void {
  const latest = useRef(0);
  return useCallback(
    (knownReady?: boolean) => {
      const id = ++latest.current;
      const apply = (ready: boolean | null): void =>
        setSession((cur) => ({ ...cur, modelProvidersReady: ready }));
      if (knownReady !== undefined) return apply(knownReady);
      api
        .getMe()
        .then((me) => id === latest.current && apply(me.modelProvidersReady ?? null))
        .catch(() => undefined);
    },
    [api, setSession],
  );
}

type AgentEdits = Pick<
  SessionControl,
  'applyAgent' | 'replaceAgent' | 'addAgent' | 'placeAgent' | 'removeAgent' | 'setDefaultAgentId'
>;

/** `session` with the agent moved to the list its status names (an archived agent last). */
function placed(session: Session, agent: Agent): Session {
  const others = (list: Agent[]): Agent[] => list.filter((a) => a.id !== agent.id);
  if (isArchived(agent)) {
    return {
      ...session,
      agents: others(session.agents),
      archivedAgents: [...others(session.archivedAgents), agent],
    };
  }
  const active = session.agents.some((a) => a.id === agent.id)
    ? session.agents.map((a) => (a.id === agent.id ? agent : a))
    : [...session.agents, agent];
  return { ...session, agents: active, archivedAgents: others(session.archivedAgents) };
}

function useAgentPlacement(setSession: Dispatch<SetStateAction<Session>>) {
  const placeAgent = useCallback(
    (agent: Agent) => setSession((s) => (s.phase === 'ready' ? placed(s, agent) : s)),
    [setSession],
  );
  const removeAgent = useCallback(
    (id: string) => setSession((s) => (s.phase === 'ready' ? withoutAgent(s, id) : s)),
    [setSession],
  );
  const setDefaultAgentId = useCallback(
    (id: string) => setSession((s) => (s.phase === 'ready' ? { ...s, defaultAgentId: id } : s)),
    [setSession],
  );
  return { placeAgent, removeAgent, setDefaultAgentId };
}

function withoutAgent(session: Session, id: string): Session {
  return {
    ...session,
    agents: session.agents.filter((a) => a.id !== id),
    archivedAgents: session.archivedAgents.filter((a) => a.id !== id),
  };
}

function useAgentEdits(setSession: Dispatch<SetStateAction<Session>>): AgentEdits {
  /** Updates the agent list of a ready session; other phases are left alone. */
  const editAgents = useCallback(
    (edit: (agents: Agent[]) => Agent[]) => {
      setSession((s) => (s.phase === 'ready' ? { ...s, agents: edit(s.agents) } : s));
    },
    [setSession],
  );
  const applyAgent = useCallback(
    (id: string, pin: AgentPin) =>
      editAgents((agents) => agents.map((a) => (a.id === id ? { ...a, ...pin } : a))),
    [editAgents],
  );
  const replaceAgent = useCallback(
    (agent: Agent) =>
      editAgents((agents) => agents.map((a) => (a.id === agent.id ? savedOver(a, agent) : a))),
    [editAgents],
  );
  const addAgent = useCallback(
    (agent: Agent) => editAgents((agents) => [...agents.filter((a) => a.id !== agent.id), agent]),
    [editAgents],
  );
  return { applyAgent, replaceAgent, addAgent, ...useAgentPlacement(setSession) };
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
    resetSkew();
    setSession(SIGNED_OUT);
  }, []);
  const edits = useAgentEdits(setSession);
  const refresh = useRefresh(api, expire, setSession);
  const refreshProviders = useRefreshProviders(api, setSession);
  const retry = useRetry(api, signed, session.phase, setSession);
  const bootstrap = useBootstrap(api, expire, refresh);
  useEffect(() => watchAuth(auth, api, signed, setSession), [auth, api]);
  return {
    ...session,
    expire,
    refreshProviders,
    ...edits,
    refresh,
    retry,
    bootstrap,
  };
}
