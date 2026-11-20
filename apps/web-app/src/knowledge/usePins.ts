import { useState } from 'react';
import { ApiError, isUnauthorized } from '../api';
import { useLoad } from '../agents/useLoad';
import type { AgentPins, CreatePin, KnowledgeApi } from './knowledgeApi';

/** The calls the pins section makes. */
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

/**
 * Says a failed pin call in plain words, from the server's error code.
 * @param error - what the call rejected with.
 * @returns the text to show.
 */
export function pinErrorText(error: unknown): string {
  const reason = error instanceof ApiError ? error.reason : '';
  return PIN_ERROR_TEXT[reason] ?? GENERIC_ERROR;
}

/** What {@link usePins} returns. */
export interface Pins {
  /** The agent's pins; null while loading, when the feature is off or when the load failed. */
  pins: AgentPins | null;
  /** Plain-words text of the last failed change; null when there is none. */
  error: string | null;
  /** True while a change is in flight. */
  busy: boolean;
  /** Pins a file or a typed text; resolves true when it was saved. */
  add: (body: CreatePin) => Promise<boolean>;
  /** Sets whether the pin counts as trusted. */
  setTrusted: (pinId: string, trusted: boolean) => Promise<boolean>;
  /** Re-reads the pin's source file. */
  refresh: (pinId: string) => Promise<boolean>;
  /** Removes the pin. */
  remove: (pinId: string) => Promise<boolean>;
}

/** Runs one change at a time: tracks busy and the plain-words error, reloads on success. */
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

/**
 * Loads the agent's pinned documents and runs the changes on them; each change loads the list
 * again. A deployment without the feature, a failed load or a client without the call all leave
 * `pins` null.
 * @param api - the pin calls.
 * @param agentId - the agent whose pins are shown.
 * @param onUnauthorized - called when the session ended.
 * @returns the pins, the last error and the changes.
 */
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
