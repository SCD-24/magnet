import { isAttachmentOnly, type Turn } from './chatTypes';
import { MessageText } from './MessageText';
import { TurnAttachments } from './TurnAttachments';

/** Label above a side question (`/btw`). */
export const SIDE_QUESTION_LABEL = 'Side question';

/** The item's classes: a side question and a fork's inherited message are set apart. */
function turnClass(turn: Turn): string {
  const extra = [turn.side ? ' turn-side' : '', turn.inherited ? ' turn-inherited' : ''];
  return `turn turn-user${extra.join('')}`;
}

/**
 * A user's message: the text bubble (none for an attachment-only turn) and its attached files.
 * @param props - the user turn.
 * @returns the list item.
 */
export function UserTurn({ turn }: { turn: Turn }) {
  const files = turn.attachments ?? [];
  return (
    <li className={turnClass(turn)}>
      <div className="turn-user-body">
        {!isAttachmentOnly(turn) && (
          <div className="turn-bubble">
            {turn.side && <span className="side-question-label">{SIDE_QUESTION_LABEL}</span>}
            <span className="visually-hidden">You: </span>
            <MessageText text={turn.text} />
          </div>
        )}
        {files.length > 0 && <TurnAttachments attachments={files} />}
      </div>
    </li>
  );
}
