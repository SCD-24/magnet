import { useState } from 'react';
import type { Turn } from './chatState';

interface Quiet {
  /** True once older history loaded into a thread that showed no turns. */
  empty: boolean;
  /** Id of the newest turn that arrived that way. */
  turnId?: string;
}

/**
 * The turns the live region announces from. Older messages are never announced: when they are
 * the first ones a thread shows, it stays quiet until a newer turn follows them.
 * @param turns - the thread's turns.
 * @param loadingOlder - true while an older page loads.
 * @returns the turns, or none while the newest one is older history.
 */
export function useAnnouncedTurns(turns: Turn[], loadingOlder: boolean): Turn[] {
  const [quiet, setQuiet] = useState<Quiet>({ empty: false });
  const newest = turns[turns.length - 1]?.id;
  // A load that ends with still nothing to show mutes nothing.
  if (newest === undefined && quiet.empty !== loadingOlder) setQuiet({ empty: loadingOlder });
  if (quiet.empty && newest !== undefined) setQuiet({ empty: false, turnId: newest });
  const muted = newest !== undefined && (quiet.empty || newest === quiet.turnId);
  return muted ? [] : turns;
}
