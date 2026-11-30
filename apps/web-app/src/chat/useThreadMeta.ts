import type { ThreadState } from '@magnet/api-contract';
import { useCallback, useEffect, useState } from 'react';
import type { Api } from '../api';
import type { Turn } from './chatTypes';
import { FORKED_REASON, forkedTurns, readForkParents } from './forkedHistory';

/** Shown in place of a fork's inherited messages when they could not be read. */
export const FORKED_FAILED_TEXT = "Forked from an earlier chat. Its messages couldn't be loaded.";

/** A thread's stored state and, for a fork, the parent's messages it starts from. */
export interface ThreadMeta {
  /** The stored state; undefined until read, or when there is no thread client. */
  state?: ThreadState;
  /** Takes the state a command saved or read. */
  setState: (state: ThreadState) => void;
  /** A fork's inherited turns (header first); empty for any other thread. */
  forked: Turn[];
}

const NO_TURNS: Turn[] = [];

/** Reads the thread's state once its id is known; a failed read leaves it unknown. */
function useStoredState(api: Api, threadId: string | undefined) {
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
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api, threadId]);
  const state = stored?.thread_id === threadId ? stored : undefined;
  return { state, setStored };
}

function failedTurns(): Turn[] {
  return [
    { id: 'inherited-header', role: 'note', reason: FORKED_REASON, text: FORKED_FAILED_TEXT },
  ];
}

/** Loads the parents' messages of a fork; nothing for a thread that is not one. */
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

/**
 * The open thread's stored state (title, archive, goal, fork point) and a fork's inherited turns.
 * @param api - backend client; without its thread client nothing is read.
 * @param threadId - the open thread; undefined while it is looked up.
 * @returns the state, its setter for commands, and the inherited turns.
 */
export function useThreadMeta(api: Api, threadId: string | undefined): ThreadMeta {
  const { state, setStored } = useStoredState(api, threadId);
  const forked = useForkedTurns(api, state);
  const setState = useCallback((next: ThreadState) => setStored(next), [setStored]);
  return { state, setState, forked };
}
