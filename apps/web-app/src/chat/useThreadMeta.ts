import type { ThreadState } from '@magnet/api-contract';
import { useCallback, useEffect, useState } from 'react';
import { isUnauthorized, type Api } from '../api';
import type { Turn } from './chatTypes';
import { FORKED_REASON, forkedTurns, readForkParents } from './forkedHistory';

export const FORKED_FAILED_TEXT = "Forked from an earlier chat. Its messages couldn't be loaded.";

export interface ThreadMeta {
  state?: ThreadState;
  setState: (state: ThreadState) => void;
  forked: Turn[];
}

const NO_TURNS: Turn[] = [];

function useStoredState(api: Api, threadId: string | undefined, onUnauthorized?: () => void) {
  const [stored, setStored] = useState<ThreadState>();
  useEffect(() => {
    const threads = api.threads;
    if (threadId === undefined || !threads) return undefined;
    let active = true;
    threads
      .getThreadState(threadId)
      .then((state) => {
        if (active && state) setStored(state);
      })
      .catch((error: unknown) => {
        if (active && isUnauthorized(error)) onUnauthorized?.();
      });
    return () => {
      active = false;
    };
  }, [api, threadId, onUnauthorized]);
  const state = stored?.thread_id === threadId ? stored : undefined;
  return { state, setStored };
}

function failedTurns(): Turn[] {
  return [
    { id: 'inherited-header', role: 'note', reason: FORKED_REASON, text: FORKED_FAILED_TEXT },
  ];
}

function useForkedTurns(api: Api, state: ThreadState | undefined): Turn[] {
  const [loaded, setLoaded] = useState<{ key: string; turns: Turn[] }>();
  const parentId = state?.parent_thread_id ?? null;
  const cutoff = state?.parent_cutoff_at ?? null;
  const key = parentId === null ? undefined : `${state?.thread_id ?? ''}:${parentId}`;
  useEffect(() => {
    const threads = api.threads;
    if (key === undefined || cutoff === null || !threads) return undefined;
    let active = true;
    const done = (turns: Turn[]): void => {
      if (active) setLoaded({ key, turns });
    };
    readForkParents(api, threads, { parent_thread_id: parentId, parent_cutoff_at: cutoff })
      .then(({ segments, title }) => done(forkedTurns(segments, title)))
      .catch(() => done(failedTurns()));
    return () => {
      active = false;
    };
  }, [api, key, parentId, cutoff]);
  return loaded && loaded.key === key ? loaded.turns : NO_TURNS;
}

export function useThreadMeta(
  api: Api,
  threadId: string | undefined,
  onUnauthorized?: () => void,
): ThreadMeta {
  const { state, setStored } = useStoredState(api, threadId, onUnauthorized);
  const forked = useForkedTurns(api, state);
  const setState = useCallback((next: ThreadState) => setStored(next), [setStored]);
  return { state, setState, forked };
}
