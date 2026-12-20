import { useState } from 'react';
import { ApiError, isUnauthorized } from '../api';
import { useLoad } from '../agents/useLoad';
import type { AgentPins, CreatePin, KnowledgeApi } from './knowledgeApi';

export type PinsApi = Pick<
  KnowledgeApi,
  'listPins' | 'createPin' | 'setPinTrusted' | 'refreshPin' | 'deletePin'
>;

const PIN_ERROR_TEXT: Record<string, string> = {
  pin_limit: 'Limit reached. Remove a pinned document to add another.',
  pin_too_large: 'Too large. That text does not fit in the space left for pinned documents.',
  pin_source_missing: 'File not found. Check the path in the shared files.',
  pin_unreadable: 'That file cannot be read as text.',
  pin_not_found: 'That pinned document no longer exists.',
};

const GENERIC_ERROR = 'Could not change the pinned documents. Try again.';

export function pinErrorText(error: unknown): string {
  const reason = error instanceof ApiError ? error.reason : '';
  return PIN_ERROR_TEXT[reason] ?? GENERIC_ERROR;
}

export interface Pins {
  pins: AgentPins | null;
  error: string | null;
  busy: boolean;
  add: (body: CreatePin) => Promise<boolean>;
  setTrusted: (pinId: string, trusted: boolean) => Promise<boolean>;
  refresh: (pinId: string) => Promise<boolean>;
  remove: (pinId: string) => Promise<boolean>;
}

function useChange(onUnauthorized: () => void, reload: () => void) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (change: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await change();
      reload();
      return true;
    } catch (failure) {
      if (isUnauthorized(failure)) onUnauthorized();
      else setError(pinErrorText(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, run };
}

export function usePins(api: PinsApi, agentId: string, onUnauthorized: () => void): Pins {
  const load = useLoad(() => api.listPins(agentId), agentId, onUnauthorized);
  const { error, busy, run } = useChange(onUnauthorized, load.retry);
  return {
    pins: load.data,
    error,
    busy,
    add: (body) => run(() => api.createPin(agentId, body)),
    setTrusted: (pinId, trusted) => run(() => api.setPinTrusted(agentId, pinId, trusted)),
    refresh: (pinId) => run(() => api.refreshPin(agentId, pinId)),
    remove: (pinId) => run(() => api.deletePin(agentId, pinId)),
  };
}
