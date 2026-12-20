import { useMemo } from 'react';
import type { ThreadEntry } from './agentMessageGroups';
import type { Approvals } from './approvals';
import type { Questions } from './questions';
import type { PendingView, Turn } from './chatState';
import type { PreviousView } from './historySession';
import { scrollEntries } from './scrollEntries';
import { newMessagesLabel, useThreadScroll, type ThreadScroll } from './useThreadScroll';

const PILL_ARROW_PX = 16;
const LATEST_ARROW_PX = 18;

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

export interface ThreadScrollingInput {
  turns: Turn[];
  approvals?: Approvals;
  questions?: Questions;
  streaming?: object;
  pending?: PendingView;
  focusId?: string;
  focusMessageId?: string;
  status?: 'ready' | 'loading' | 'error';
  previous?: PreviousView;
}

export function useThreadScrolling(input: ThreadScrollingInput): ThreadScroll {
  const { turns, approvals, streaming, pending, focusId, focusMessageId } = input;
  const list = approvals?.state.approvals;
  const asked = input.questions?.state.questions;
  const entries = useMemo(
    () => scrollEntries(turns, approvals, input.questions),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [turns, list, asked],
  );
  const tail = streaming ? (pending?.phase ?? 'typing') : '';
  const hold = focusId !== undefined || focusMessageId !== undefined;
  const ready = (input.status ?? 'ready') === 'ready';
  const olderLoading = input.previous?.status === 'loading';
  return useThreadScroll({ ready, hold, entries, tail, olderLoading });
}
