import type { ThreadState } from '@magnet/api-contract';
import type { Api, ApiEvent, ThreadItem } from '../api';
import type { Turn } from './chatTypes';
import { readWholeThread } from './commands/threadExport';
import { initialThreadState, threadReducer } from './threadReducer';
import type { ThreadsApi } from './threadsApi';

/** How many forks back the inherited history is followed (a fork of a fork of …). */
export const MAX_FORK_DEPTH = 5;
/** Reason of the header note above a fork's inherited messages. */
export const FORKED_REASON = 'forked';
/** Name of a parent thread without a title. */
export const UNTITLED_PARENT = 'an earlier chat';
const INHERITED_PREFIX = 'inherited-';

/** The header copy above a fork's inherited messages. */
export function forkedHeaderText(title: string | null): string {
  return `Forked from ${title ?? UNTITLED_PARENT}`;
}

/** One parent's items that belong to the fork: those at or before the cutoff. */
interface Segment {
  threadId: string;
  items: ApiEvent[];
}

function within(item: ThreadItem, cutoffMs: number): item is ApiEvent {
  if (!('payload' in item) || item.occurred_at === undefined) return false;
  return Date.parse(item.occurred_at) <= cutoffMs;
}

/** The earlier of two cutoffs; the nested parent's history stops at the first fork point. */
function earlier(cutoff: string, other: string | null): string {
  if (other === null) return cutoff;
  return Date.parse(other) < Date.parse(cutoff) ? other : cutoff;
}

interface Step {
  segment: Segment;
  parent: ThreadState;
}

async function readParent(api: Api, threads: ThreadsApi, id: string, cutoff: string) {
  const [items, parent] = await Promise.all([readWholeThread(api, id), threads.getThreadState(id)]);
  const cutoffMs = Date.parse(cutoff);
  const step: Step = {
    segment: { threadId: id, items: items.filter((item) => within(item, cutoffMs)) },
    parent,
  };
  return step;
}

/**
 * Reads the parents of a fork, nearest first, each cut at the point the fork was made.
 * @param api - backend client (history paging).
 * @param threads - thread state client.
 * @param fork - the fork's state.
 * @returns the segments, oldest ancestor first, and the nearest parent's title.
 */
export async function readForkParents(
  api: Api,
  threads: ThreadsApi,
  fork: Pick<ThreadState, 'parent_thread_id' | 'parent_cutoff_at'>,
): Promise<{ segments: Segment[]; title: string | null }> {
  const segments: Segment[] = [];
  let title: string | null = null;
  let id = fork.parent_thread_id;
  let cutoff = fork.parent_cutoff_at;
  while (id !== null && cutoff !== null && segments.length < MAX_FORK_DEPTH) {
    const { segment, parent } = await readParent(api, threads, id, cutoff);
    if (segments.length === 0) title = parent.title;
    segments.unshift(segment);
    id = parent.parent_thread_id;
    cutoff = parent.parent_cutoff_at === null ? null : earlier(cutoff, parent.parent_cutoff_at);
  }
  return { segments, title };
}

function inherited(turn: Turn): Turn {
  const { role, text, at, agentId, attachments } = turn;
  const base: Turn = { id: `${INHERITED_PREFIX}${turn.id}`, role, text, inherited: true };
  return {
    ...base,
    ...(at ? { at } : {}),
    ...(agentId ? { agentId } : {}),
    ...(attachments ? { attachments } : {}),
  };
}

/**
 * The inherited turns of a fork: each parent's user messages and replies (side answers left out),
 * muted, under a 'Forked from <title>' header.
 * @param segments - the parents' items, oldest ancestor first.
 * @param title - the nearest parent's title.
 * @returns the turns to show above the fork's own.
 */
export function forkedTurns(segments: readonly Segment[], title: string | null): Turn[] {
  const turns = segments.flatMap(({ threadId, items }) => {
    const state = threadReducer(initialThreadState, { type: 'page', events: items, threadId });
    return state.turns.filter(
      (turn) => (turn.role === 'user' || turn.role === 'agent') && !turn.side,
    );
  });
  const header: Turn = {
    id: `${INHERITED_PREFIX}header`,
    role: 'note',
    reason: FORKED_REASON,
    text: forkedHeaderText(title),
  };
  return [header, ...turns.map(inherited)];
}
