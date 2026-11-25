import { useCallback, useEffect, useState } from 'react';
import type { ChatState } from './chatTypes';
import type { HistoryPages } from './useThreadHistory';

/** What a failure card's Retry needs to load its message first. */
export interface OlderRetryArgs {
  /** Retries a failure card or the stalled row (useChat's own Retry). */
  retry: (turnId: string) => void;
  state: ChatState;
  /** Whether older history is left, and the load of older pages up to a user message. */
  previous: Pick<HistoryPages, 'hasPrevious' | 'loadToMessage'>;
}

/**
 * Retry for a history loaded from its newest end. A failure card whose message is older than the
 * shown history has no message yet (a full load would have given it one): its Retry first loads
 * older pages until a user message is shown, then retries with the message the rebuilt thread
 * gives the card, as a full load would. When that load fails nothing is sent and the Load
 * previous error shows; the card's Retry tries again.
 * @param args - the plain Retry, the thread state and the older-page load.
 * @returns the Retry to give the cards.
 */
export function useOlderRetry({ retry, state, previous }: OlderRetryArgs) {
  const [due, setDue] = useState<string | null>(null);
  useEffect(() => {
    if (due === null) return;
    setDue(null);
    retry(due);
  }, [due, retry]);
  const { turns } = state;
  const { hasPrevious, loadToMessage } = previous;
  return useCallback(
    (turnId: string) => {
      const card = turns.find((turn) => turn.id === turnId && turn.role === 'failure');
      if (!card || card.userTurnId !== undefined || !hasPrevious) return retry(turnId);
      void loadToMessage().then((loaded) => {
        if (loaded) setDue(turnId);
      });
    },
    [turns, hasPrevious, retry, loadToMessage],
  );
}
