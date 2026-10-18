import { CheckIcon, CopyIcon } from './CopyIcons';
import { selectContents, useCopy } from './useCopy';

/** Props of ReplyActions. */
export interface ReplyActionsProps {
  /** The reply's raw markdown source; what Copy reply puts on the clipboard. */
  text: string;
  /** The newest agent reply keeps its row visible without hover or focus. */
  latest?: boolean;
}

/**
 * Row under an agent bubble holding the reply actions (today: Copy reply).
 * @param props - the reply source and whether it is the latest reply.
 * @returns the actions row.
 */
export function ReplyActions({ text, latest = false }: ReplyActionsProps) {
  const { state, copy } = useCopy();
  return (
    <div className={latest ? 'reply-actions reply-actions-latest' : 'reply-actions'}>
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
    </div>
  );
}
