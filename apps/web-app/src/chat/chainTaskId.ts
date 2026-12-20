import type { ThreadEntry } from './agentMessageGroups';

export function stampOf(entry: ThreadEntry): string | undefined {
  return entry.type === 'turn' ? entry.turn.at : entry.chain.root.at;
}
