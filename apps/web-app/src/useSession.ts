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
import { gatePhaseOf, type GatePhase } from './gatePhases';
import { parseLicense } from './license/licenseModel';
import { savedOver } from './savedAgent';
import { applyServerBuild, resetSkew } from './version/skewState';

export type Phase = 'loading' | 'signedOut' | 'ready' | 'error' | AccountPhase | GatePhase;
export type AccountPhase = 'pending' | 'rejected' | 'suspended';

export interface Session {
  phase: Phase;
  agents: Agent[];
  archivedAgents: Agent[];
  defaultAgentId: string | null;
  error: string | null;
  modelProvidersReady: boolean | null;
  username: string;
  signedOutReason: SignedOutReason | null;
  agentBootstrap: AgentBootstrapStatus | null;
  firstAgentId: string | null;
  isAdmin: boolean;
  license: License | null;
}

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

export async function fetchAllAgents(api: Api): Promise<Agent[]> {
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
  const gate = gatePhaseOf(error);
  if (gate !== undefined) return { ...LOADING, phase: gate };
  const notProvisioned = error instanceof ApiError && error.code === 'not_provisioned';
  const message = notProvisioned ? NOT_PROVISIONED : LOAD_FAILED;
  return { ...LOADING, phase: 'error', error: message };
}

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

export interface SessionControl extends Session {
  expire: () => void;
  refreshProviders: (knownReady?: boolean) => void;
  applyAgent: (id: string, pin: AgentPin) => void;
  replaceAgent: (agent: Agent) => void;
  refresh: () => Promise<void>;
  addAgent: (agent: Agent) => void;
  placeAgent: (agent: Agent) => void;
  removeAgent: (id: string) => void;
  setDefaultAgentId: (id: string) => void;
  retry: () => void;
  bootstrap: () => Promise<void>;
}

export type AgentPin = Pick<Agent, 'version' | 'model_provider' | 'model_id'>;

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
    if (phaseRef.current !== 'error' && phaseRef.current !== 'erasure_pending') return;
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
