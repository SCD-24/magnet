import { useState } from 'react';
import type { Turn } from './chatState';

interface Quiet {
  empty: boolean;
  turnId?: string;
}

export function useAnnouncedTurns(turns: Turn[], loadingOlder: boolean): Turn[] {
  const [quiet, setQuiet] = useState<Quiet>({ empty: false });
  const newest = turns[turns.length - 1]?.id;
  if (newest === undefined && quiet.empty !== loadingOlder) setQuiet({ empty: loadingOlder });
  if (quiet.empty && newest !== undefined) setQuiet({ empty: false, turnId: newest });
  const muted = newest !== undefined && (quiet.empty || newest === quiet.turnId);
  return muted ? [] : turns;
}
