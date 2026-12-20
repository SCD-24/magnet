import { useCallback, useEffect, useState } from 'react';
import type { ChatState } from './chatTypes';
import type { HistoryPages } from './useThreadHistory';

export interface OlderRetryArgs {
  retry: (turnId: string) => void;
  state: ChatState;
  previous: Pick<HistoryPages, 'hasPrevious' | 'loadToMessage'>;
}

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
