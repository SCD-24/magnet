import { useMemo } from 'react';
import { groupTurns, type ThreadEntry } from './agentMessageGroups';
import type { Approvals } from './approvals';
import type { PendingView, Turn } from './chatState';
import {
  newMessagesLabel,
  useThreadScroll,
  type ScrollEntry,
  type ThreadScroll,
} from './useThreadScroll';

const PILL_ARROW_PX = 16;
const LATEST_ARROW_PX = 18;

/**
 * Stable key of a top-level list entry.
 * @param entry - a single turn or an agent-to-agent chain.
 * @returns the id of the turn, or of the chain's first message.
 */
export function entryKey(entry: ThreadEntry): string {
  return entry.type === 'turn' ? entry.turn.id : entry.chain.root.id;
}

function DownArrow({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M12 5v14m0 0l-6-6m6 6l6-6"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function NewMessagesPill({ unread, jump }: { unread: number; jump: () => void }) {
  const label = newMessagesLabel(unread);
  return (
    <button type="button" className="thread-pill" aria-label={`Jump to ${label}`} onClick={jump}>
      <DownArrow size={PILL_ARROW_PX} />
      <span className="thread-pill-label">{label}</span>
    </button>
  );
}

function JumpToLatest({ jump }: { jump: () => void }) {
  return (
    <button type="button" className="thread-latest" aria-label="Jump to latest" onClick={jump}>
      <DownArrow size={LATEST_ARROW_PX} />
    </button>
  );
}

/**
 * The new-messages pill, or the Jump to latest button, over the thread's bottom edge.
 * @param props - the scroll state of the thread.
 * @param props.scroll - unread count, distance flag and the jump action.
 * @returns the floating control, or an empty anchor when none applies.
 */
export function ScrollChrome({ scroll }: { scroll: ThreadScroll }) {
  const { unread, far, jump } = scroll;
  return (
    <div className="thread-jump">
      <div className="thread-jump-column">
        {unread > 0 && <NewMessagesPill unread={unread} jump={jump} />}
        {unread === 0 && far && <JumpToLatest jump={jump} />}
      </div>
    </div>
  );
}

/** What the scroll behaviour needs to know about each list entry; notes and own turns never count. */
function scrollEntries(turns: Turn[], approvals: Approvals | undefined): ScrollEntry[] {
  const entries = groupTurns(turns).map((entry): ScrollEntry => {
    if (entry.type === 'chain') return { key: entryKey(entry), counts: true, own: false };
    const { role } = entry.turn;
    return { key: entry.turn.id, counts: role !== 'user' && role !== 'note', own: role === 'user' };
  });
  const cards = (approvals?.state.approvals ?? []).map((approval): ScrollEntry => ({
    key: `approval:${approval.id}`,
    counts: true,
    own: false,
  }));
  return [...entries, ...cards];
}

/** The parts of Thread's props that drive its scroll behaviour. */
export interface ThreadScrollingInput {
  turns: Turn[];
  approvals?: Approvals;
  /** Set while an agent's reply streams; the typing row follows the last turn. */
  streaming?: object;
  pending?: PendingView;
  focusId?: string;
  focusMessageId?: string;
  status?: 'ready' | 'loading' | 'error';
}

/**
 * Scroll behaviour of a thread, fed from its turns and approvals.
 * @param input - the thread's turns, approvals, pending state and deep-link targets.
 * @returns the scroll state to render.
 */
export function useThreadScrolling(input: ThreadScrollingInput): ThreadScroll {
  const { turns, approvals, streaming, pending, focusId, focusMessageId } = input;
  const list = approvals?.state.approvals;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const entries = useMemo(() => scrollEntries(turns, approvals), [turns, list]);
  const tail = streaming ? (pending?.phase ?? 'typing') : '';
  const hold = focusId !== undefined || focusMessageId !== undefined;
  return useThreadScroll({ ready: (input.status ?? 'ready') === 'ready', hold, entries, tail });
}
