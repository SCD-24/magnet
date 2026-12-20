import { useCallback, useEffect, useState } from 'react';
import { isUnauthorized, type Api, type AttachmentRef } from '../api';
import type { HistoryStatus } from './useChat';

type LookupStatus = 'loading' | 'error' | 'ready';

interface Lookup {
  status: LookupStatus;
  threadId?: string;
}

interface LookupArgs {
  api: Api;
  agentId: string;
  enabled: boolean;
  onUnauthorized: () => void;
}

function lookupLatest(a: LookupArgs, isActive: () => boolean): Promise<Lookup | null> {
  return a.api
    .listAgentThreads(a.agentId, { limit: 1 })
    .then((list): Lookup | null => ({ status: 'ready', threadId: list.threads[0]?.thread_id }))
    .catch((error: unknown): Lookup | null => {
      if (!isUnauthorized(error)) return { status: 'error' };
      if (isActive()) a.onUnauthorized();
      return null;
    });
}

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

export interface ThreadChoiceArgs {
  api: Api;
  agentId: string;
  newId: () => string;
  onUnauthorized: () => void;
  reopenedThreadId?: string;
  roomId?: string;
  fresh?: boolean;
}

export interface ThreadChoice {
  threadId: string;
  resumed: boolean;
  status: LookupStatus;
  initialHistory: HistoryStatus;
  retry: () => void;
}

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

export type StreamMode = 'wait' | 'fresh' | 'resumed';

export function streamMode({ status, resumed }: ThreadChoice): StreamMode {
  if (status !== 'ready') return 'wait';
  return resumed ? 'resumed' : 'fresh';
}

interface Gated {
  send: (text: string, attachments?: AttachmentRef[]) => void;
  posting: boolean;
  history: HistoryStatus;
  retryHistory: () => void;
}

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
