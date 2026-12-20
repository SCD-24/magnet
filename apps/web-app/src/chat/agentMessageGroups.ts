import type { Turn } from './chatState';

export interface MessageChain {
  root: Turn;
  replies: Turn[];
}

export type ThreadEntry =
  { type: 'turn'; turn: Turn; index: number } | { type: 'chain'; chain: MessageChain };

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
