import { groupTurns, type ThreadEntry } from './agentMessageGroups';
import type { Approvals } from './approvals';
import type { Questions } from './questions';
import type { Turn } from './chatState';
import type { ScrollEntry } from './useThreadScroll';

/** Ids numbered by position, which a history replay renumbers when it adds older turns. */
const POSITIONAL_ID = /^(send-error|stop-error|cancelled)-\d+$/;

/**
 * A key per turn that survives older history being added: its id, except that a positionally
 * numbered turn is told by its kind, text and how many equal ones follow it.
 */
function stableKeys(turns: Turn[]): Map<Turn, string> {
  const keys = new Map<Turn, string>();
  const later = new Map<string, number>();
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    const kind = POSITIONAL_ID.exec(turn.id)?.[1];
    if (kind === undefined) {
      keys.set(turn, turn.id);
      continue;
    }
    const signature = `${kind}:${turn.text}`;
    const nth = later.get(signature) ?? 0;
    later.set(signature, nth + 1);
    keys.set(turn, `${signature}#${String(nth)}`);
  }
  return keys;
}

function turnEntry(entry: ThreadEntry, keys: Map<Turn, string>): ScrollEntry {
  if (entry.type === 'chain') {
    const { root, replies } = entry.chain;
    return { key: root.id, also: replies.map((reply) => reply.id), counts: true, own: false };
  }
  const { role } = entry.turn;
  const key = keys.get(entry.turn) ?? entry.turn.id;
  return { key, counts: role !== 'user' && role !== 'note', own: role === 'user' };
}

/**
 * What the scroll behaviour needs to know about each list entry; notes and own turns never count.
 * @param turns - the thread's turns in order.
 * @param approvals - the thread's approvals, listed after the turns.
 * @param questions - the thread's questions, listed after the approvals.
 * @returns the entries in the order shown.
 */
export function scrollEntries(
  turns: Turn[],
  approvals: Approvals | undefined,
  questions?: Questions,
): ScrollEntry[] {
  const keys = stableKeys(turns);
  const entries = groupTurns(turns).map((entry) => turnEntry(entry, keys));
  const cards = (approvals?.state.approvals ?? []).map((approval): ScrollEntry => ({
    key: `approval:${approval.id}`,
    counts: true,
    own: false,
    card: true,
  }));
  const open = (questions?.state.questions ?? []).map((asked): ScrollEntry => ({
    key: 'question:' + asked.id,
    counts: true,
    own: false,
    card: true,
  }));
  return [...entries, ...cards, ...open];
}
