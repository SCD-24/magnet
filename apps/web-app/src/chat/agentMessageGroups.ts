import type { Turn } from './chatState';

/** An agent-message chain: the first message of a correlation id, then its replies in order. */
export interface MessageChain {
  root: Turn;
  replies: Turn[];
}

/** One top-level entry of the thread: a plain turn or a whole agent-message chain. */
export type ThreadEntry =
  { type: 'turn'; turn: Turn; index: number } | { type: 'chain'; chain: MessageChain };

/**
 * Groups agent messages sharing a correlation id into one chain placed where the chain starts;
 * every other turn stays in place. A message without a correlation id is a chain of its own.
 * @param turns - the thread's turns in order.
 * @returns the entries to render.
 */
export function groupTurns(turns: Turn[]): ThreadEntry[] {
  const entries: ThreadEntry[] = [];
  const chains = new Map<string, MessageChain>();
  turns.forEach((turn, index) => {
    if (turn.role !== 'agent-message') {
      entries.push({ type: 'turn', turn, index });
      return;
    }
    const existing = turn.correlationId ? chains.get(turn.correlationId) : undefined;
    if (existing) {
      existing.replies.push(turn);
      return;
    }
    const chain: MessageChain = { root: turn, replies: [] };
    if (turn.correlationId) chains.set(turn.correlationId, chain);
    entries.push({ type: 'chain', chain });
  });
  return entries;
}
