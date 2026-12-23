import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentUsage } from '@magnet/api-contract';
import type { AgentUsageRange } from '../agentsApi';
import { isUnauthorized, type Agent, type Api } from '../api';

export const MAX_PARALLEL = 4;

type Outcomes = Record<string, AgentUsage | 'failed'>;

export interface AllAgentUsage {
  outcomes: Outcomes;
  retryFailed: () => void;
  reload: () => void;
}

interface Inputs {
  api: Pick<Api, 'getAgentUsage'>;
  onUnauthorized: () => void;
  range?: AgentUsageRange;
}

async function pool(ids: string[], live: () => boolean, work: (id: string) => Promise<void>) {
  const queue = [...ids];
  const worker = async (): Promise<void> => {
    for (let id = queue.shift(); id !== undefined && live(); id = queue.shift()) await work(id);
  };
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, ids.length) }, worker));
}

const SEP = '\u0000';

type Latest = {
  api: Inputs['api'];
  onUnauthorized: () => void;
  outcomes: Outcomes;
  range?: AgentUsageRange;
};

function startLoading(idsKey: string, latest: { current: Latest }, record: Record_): () => void {
  let live = true;
  const todo =
    idsKey === ''
      ? []
      : idsKey.split(SEP).filter((id) => latest.current.outcomes[id] === undefined);
  const load = async (id: string): Promise<void> => {
    try {
      const { api, range } = latest.current;
      const usage = range ? await api.getAgentUsage(id, range) : await api.getAgentUsage(id);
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

export function useAllAgentUsage(inputs: Inputs, agents: Pick<Agent, 'id'>[]): AllAgentUsage {
  const idsKey = agents.map((agent) => agent.id).join(SEP);
  const rangeKey = inputs.range ? `${inputs.range.from ?? ''}|${inputs.range.to ?? ''}` : 'default';
  const key = `${rangeKey}::${idsKey}`;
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
    return startLoading(idsKey, latest, record);
  }, [key, idsKey, attempt]);
  const retryFailed = useCallback(() => {
    const keep = ([, v]: [string, AgentUsage | 'failed']): boolean => v !== 'failed';
    setState((cur) => ({
      ...cur,
      outcomes: Object.fromEntries(Object.entries(cur.outcomes).filter(keep)),
    }));
    setAttempt((n) => n + 1);
  }, []);
  const reload = useCallback(() => {
    setState({ key, outcomes: {} });
    setAttempt((n) => n + 1);
  }, [key]);
  return { outcomes, retryFailed, reload };
}
