import type { ThreadEntry } from './agentMessageGroups';

/** ISO time an entry happened, when it carries one (a chain is stamped by its first message). */
export function stampOf(entry: ThreadEntry): string | undefined {
  return entry.type === 'turn' ? entry.turn.at : entry.chain.root.at;
}
