import { useState } from 'react';
import type { TaskVerdict } from '../brain/taskFeedbackApi';
import { CheckIcon, CopyIcon } from './CopyIcons';
import { ForkHereButton } from './forkAction';
import { selectContents, useCopy } from './useCopy';

/** Props of ReplyActions. */
export interface ReplyActionsProps {
  /** The reply's raw markdown source; what Copy reply puts on the clipboard. */
  text: string;
  /** The reply's message id; with it the chat may offer 'Fork from here'. */
  messageId?: string;
  /** The newest agent reply keeps its row visible without hover or focus. */
  latest?: boolean;
  /** The task that produced the reply; feedback needs it. */
  taskId?: string;
  /** The verdict already stored for the task; shows it pressed and locks the thumbs. */
  verdict?: TaskVerdict;
  /** The task completed; the thumbs stay hidden until then. */
  finished?: boolean;
  /** Casts a vote and resolves the stored verdict, which can differ from the one cast. */
  onVote?: (verdict: TaskVerdict) => Promise<TaskVerdict>;
}

const THUMB_UP = 'M3 7h3v7H3zM6 7l3-5c1.2 0 2 .8 2 2v2h3l-1 7H6';
const THUMB_DOWN = 'M3 9h3V2H3zM6 9l3 5c1.2 0 2-.8 2-2v-2h3l-1-7H6';
const FEEDBACK_ERROR = "Couldn't save your feedback. Try again.";

function ThumbIcon({ verdict, filled }: { verdict: TaskVerdict; filled: boolean }) {
  return (
    <svg
      className="copy-icon"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill={filled ? 'currentColor' : 'none'}
      aria-hidden="true"
    >
      <path
        d={verdict === 'up' ? THUMB_UP : THUMB_DOWN}
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function useVote(initial: TaskVerdict | undefined, onVote: ReplyActionsProps['onVote']) {
  const [stored, setStored] = useState<TaskVerdict | undefined>(initial);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const vote = async (verdict: TaskVerdict) => {
    if (!onVote || pending) return;
    setPending(true);
    setFailed(false);
    try {
      setStored(await onVote(verdict));
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  };
  return {
    pressed: initial ?? stored,
    locked: pending || (initial ?? stored) !== undefined,
    failed,
    vote,
  };
}

function FeedbackButtons({ verdict, onVote }: Pick<ReplyActionsProps, 'verdict' | 'onVote'>) {
  const { pressed, locked, failed, vote } = useVote(verdict, onVote);
  const labels = { up: 'Good answer', down: 'Bad answer' } as const;
  return (
    <>
      {(['up', 'down'] as const).map((v) => (
        <button
          key={v}
          type="button"
          className="copy-button copy-button-icon"
          aria-label={labels[v]}
          aria-pressed={pressed === v}
          disabled={locked}
          onClick={() => void vote(v)}
        >
          <ThumbIcon verdict={v} filled={pressed === v} />
        </button>
      ))}
      {failed && <span role="alert">{FEEDBACK_ERROR}</span>}
    </>
  );
}

function CopyButton({ text }: { text: string }) {
  const { state, copy } = useCopy();
  return (
    <button
      type="button"
      className="copy-button copy-button-icon"
      aria-label="Copy reply"
      data-state={state}
      onClick={(event) => {
        const bubble = event.currentTarget.closest('.turn-main')?.querySelector('.turn-bubble');
        void copy(text, () => selectContents(bubble));
      }}
    >
      {state === 'copied' ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
}

/**
 * Row under an agent bubble holding the reply actions: Copy reply, and Good/Bad answer once the task finished.
 * @param props - the reply source, whether it is the latest reply, and the feedback state.
 * @returns the actions row.
 */
export function ReplyActions({
  text,
  messageId,
  latest = false,
  taskId,
  verdict,
  finished = false,
  onVote,
}: ReplyActionsProps) {
  return (
    <div className={latest ? 'reply-actions reply-actions-latest' : 'reply-actions'}>
      <CopyButton text={text} />
      {taskId && finished && <FeedbackButtons verdict={verdict} onVote={onVote} />}
      <ForkHereButton messageId={messageId} />
    </div>
  );
}
