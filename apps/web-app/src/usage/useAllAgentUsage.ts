import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentUsage } from '@magnet/api-contract';
import { isUnauthorized, type Agent, type Api } from '../api';

/** Most usage requests in flight at once. */
export const MAX_PARALLEL = 4;

/** Outcome per agent id: usage when loaded, 'failed' when not; an id with no entry is still loading. */
type Outcomes = Record<string, AgentUsage | 'failed'>;

/** What {@link useAllAgentUsage} returns. */
export interface AllAgentUsage {
  /** Outcome per agent id. */
  outcomes: Outcomes;
  /** Loads again only the agents whose usage failed. */
  retryFailed: () => void;
}

interface Inputs {
  api: Pick<Api, 'getAgentUsage'>;
  onUnauthorized: () => void;
}

/** Runs `work` over `ids`, at most MAX_PARALLEL at a time, and stops taking ids once `live` is false. */
async function pool(ids: string[], live: () => boolean, work: (id: string) => Promise<void>) {
  const queue = [...ids];
  const worker = async (): Promise<void> => {
    for (let id = queue.shift(); id !== undefined && live(); id = queue.shift()) await work(id);
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, ids.length) }, worker));
}

const SEP = '\u0000';

type Latest = { api: Inputs['api']; onUnauthorized: () => void; outcomes: Outcomes };

/** Loads the agents without an outcome yet; the cleanup stops further requests and records. */
function startLoading(key: string, latest: { current: Latest }, record: Record_): () => void {
  let live = true;
  const todo =
    key === '' ? [] : key.split(SEP).filter((id) => latest.current.outcomes[id] === undefined);
  const load = async (id: string): Promise<void> => {
    try {
      const usage = await latest.current.api.getAgentUsage(id);
      if (live) record(id, usage);
    } catch (error: unknown) {
      if (!live) return;
      if (isUnauthorized(error)) latest.current.onUnauthorized();
      record(id, 'failed');
    }
  };
  void pool(todo, () => live, load);
  return () => {
    live = false;
  };
}

type Record_ = (id: string, outcome: AgentUsage | 'failed') => void;

/**
 * Loads the 30-day usage of each agent, a few at a time, so one failing agent never hides the rest.
 * Only an unauthorized reply calls `onUnauthorized`.
 * @param inputs - the backend and the unauthorized handler.
 * @param agents - the agents to load; a changed list of ids loads again from scratch.
 * @returns the outcomes and a retry for the failed ones.
 */
export function useAllAgentUsage(inputs: Inputs, agents: Pick<Agent, 'id'>[]): AllAgentUsage {
  const key = agents.map((agent) => agent.id).join(SEP);
  const [state, setState] = useState<{ key: string; outcomes: Outcomes }>({ key, outcomes: {} });
  const [attempt, setAttempt] = useState(0);
  const outcomes = state.key === key ? state.outcomes : {};
  const latest = useRef<Latest>({ ...inputs, outcomes });
  latest.current = { ...inputs, outcomes };
  useEffect(() => {
    const record: Record_ = (id, outcome) =>
      setState((cur) => ({
        key,
        outcomes: { ...(cur.key === key ? cur.outcomes : {}), [id]: outcome },
      }));
    return startLoading(key, latest, record);
  }, [key, attempt]);
  const retryFailed = useCallback(() => {
    const keep = ([, v]: [string, AgentUsage | 'failed']): boolean => v !== 'failed';
    setState((cur) => ({
      ...cur,
      outcomes: Object.fromEntries(Object.entries(cur.outcomes).filter(keep)),
    }));
    setAttempt((n) => n + 1);
  }, []);
  return { outcomes, retryFailed };
}
