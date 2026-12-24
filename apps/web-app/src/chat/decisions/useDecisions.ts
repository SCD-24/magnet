import type { ThreadDecision } from '@magnet/api-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Api } from '../../api';

export interface DecisionsState {
  decisions: ThreadDecision[] | null;
  failed: boolean;
  fetchedAt: string | null;
}

export interface DecisionsHandle extends DecisionsState {
  reload: () => Promise<boolean>;
}

const EMPTY: DecisionsState = { decisions: null, failed: false, fetchedAt: null };

interface Held {
  threadId: string | undefined;
  state: DecisionsState;
}

export function useDecisions(
  api: Api,
  threadId: string | undefined,
  working = false,
): DecisionsHandle {
  const [held, setHeld] = useState<Held>({ threadId, state: EMPTY });
  const latest = useRef(0);
  const reload = useCallback(async (): Promise<boolean> => {
    const threads = api.threads;
    if (threadId === undefined || !threads) return false;
    latest.current += 1;
    const call = latest.current;
    try {
      const { decisions } = await threads.getThreadDecisions(threadId);
      const fetchedAt = new Date().toISOString();
      if (call === latest.current)
        setHeld({ threadId, state: { decisions, failed: false, fetchedAt } });
      return true;
    } catch {
      const failed = (prev: Held): Held => ({
        threadId,
        state: { ...(prev.threadId === threadId ? prev.state : EMPTY), failed: true },
      });
      if (call === latest.current) setHeld(failed);
      return false;
    }
  }, [api, threadId]);
  useEffect(() => {
    void reload();
    return () => {
      latest.current += 1;
    };
  }, [reload]);
  const wasWorking = useRef(false);
  useEffect(() => {
    if (wasWorking.current && !working) void reload();
    wasWorking.current = working;
  }, [working, reload]);
  const state = held.threadId === threadId ? held.state : EMPTY;
  return { ...state, reload };
}
