import { useCallback, useEffect, useState } from 'react';
import { ApiError, type Api, type AttachmentRef } from '../api';
import type { HistoryStatus } from './useChat';

/** Where the lookup of the agent's latest 1:1 thread stands. */
type LookupStatus = 'loading' | 'error' | 'ready';

interface Lookup {
  status: LookupStatus;
  /** The latest thread; undefined when there is none or no lookup was needed. */
  threadId?: string;
}

interface LookupArgs {
  api: Api;
  agentId: string;
  /** False for rooms, reopened threads and New chat: the thread is already decided. */
  enabled: boolean;
  onUnauthorized: () => void;
}

function lookupLatest(a: LookupArgs, isActive: () => boolean): Promise<Lookup | null> {
  return a.api
    .listAgentThreads(a.agentId, { limit: 1 })
    .then((list): Lookup | null => ({ status: 'ready', threadId: list.threads[0]?.thread_id }))
    .catch((error: unknown): Lookup | null => {
      if (!(error instanceof ApiError && error.code === 'unauthorized')) return { status: 'error' };
      if (isActive()) a.onUnauthorized();
      return null;
    });
}

/** Finds the caller's most recent 1:1 thread with the agent, so a reload shows past chats. */
function useLatestThread(a: LookupArgs): Lookup & { retry: () => void } {
  const { api, agentId, enabled, onUnauthorized } = a;
  const [result, setResult] = useState<Lookup>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    let active = true;
    void lookupLatest({ api, agentId, enabled, onUnauthorized }, () => active).then((next) => {
      if (next && active) setResult(next);
    });
    return () => {
      active = false;
    };
  }, [api, agentId, enabled, attempt, onUnauthorized]);
  const retry = useCallback(() => {
    setResult({ status: 'loading' });
    setAttempt((n) => n + 1);
  }, []);
  return enabled ? { ...result, retry } : { status: 'ready', retry };
}

/** What useThreadChoice needs to know about the conversation. */
export interface ThreadChoiceArgs {
  api: Api;
  agentId: string;
  newId: () => string;
  onUnauthorized: () => void;
  /** Thread of a step-up resume, deep link or card link. */
  reopenedThreadId?: string;
  roomId?: string;
  /** New chat: skip the lookup and start a new thread. */
  fresh?: boolean;
}

/** The thread a conversation shows and how its history starts. */
export interface ThreadChoice {
  threadId: string;
  /** True when the thread already exists and its history must be loaded. */
  resumed: boolean;
  status: LookupStatus;
  /** History status before anything was loaded. */
  initialHistory: HistoryStatus;
  retry: () => void;
}

/**
 * Picks the thread: a room's, a reopened one, a fresh one (New chat) or, for a plain 1:1 chat, the
 * agent's latest existing thread, else a new one. Until the lookup is ready the thread id is only
 * a placeholder, so nothing may be sent or streamed.
 * @param a - backend, agent, id generator and the fixed thread targets, if any.
 * @returns the chosen thread id, whether it must be loaded and the lookup status.
 */
export function useThreadChoice(a: ThreadChoiceArgs): ThreadChoice {
  const known = a.roomId ?? a.reopenedThreadId;
  const plain = known === undefined && !a.fresh;
  const [initialId] = useState(() => known ?? a.newId());
  const { api, agentId, onUnauthorized } = a;
  const latest = useLatestThread({ api, agentId, enabled: plain, onUnauthorized });
  const resumed = known !== undefined || latest.threadId !== undefined;
  return {
    threadId: latest.threadId ?? initialId,
    resumed,
    status: latest.status,
    initialHistory: resumed || plain ? 'loading' : 'idle',
    retry: latest.retry,
  };
}

/** 'wait': the thread is still being looked up; 'fresh': a new thread; 'resumed': load its history. */
export type StreamMode = 'wait' | 'fresh' | 'resumed';

/** What the stream and history loader should do for this choice. */
export function streamMode({ status, resumed }: ThreadChoice): StreamMode {
  if (status !== 'ready') return 'wait';
  return resumed ? 'resumed' : 'fresh';
}

/** The chat outputs the lookup status overrides. */
interface Gated {
  send: (text: string, attachments?: AttachmentRef[]) => void;
  posting: boolean;
  history: HistoryStatus;
  retryHistory: () => void;
}

/**
 * While the lookup runs, sending is blocked and the history shows as loading; if it failed, the
 * history shows the error and its retry repeats the lookup.
 * @param choice - the thread choice.
 * @param chat - the chat's own send, posting, history and retry.
 * @returns the same four outputs, gated.
 */
export function gateByLookup(choice: ThreadChoice, chat: Gated): Gated {
  const { status } = choice;
  if (status === 'ready') return chat;
  return {
    send: () => undefined,
    posting: true,
    history: status,
    retryHistory: status === 'error' ? choice.retry : chat.retryHistory,
  };
}
