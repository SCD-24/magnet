import { isAttachmentOnly, type Turn } from './chatTypes';
import { MessageText } from './MessageText';
import { TurnAttachments } from './TurnAttachments';

/**
 * A user's message: the text bubble (none for an attachment-only turn) and its attached files.
 * @param props - the user turn.
 * @returns the list item.
 */
export function UserTurn({ turn }: { turn: Turn }) {
  const files = turn.attachments ?? [];
  return (
    <li className="turn turn-user">
      <div className="turn-user-body">
        {!isAttachmentOnly(turn) && (
          <div className="turn-bubble">
            <span className="visually-hidden">You: </span>
            <MessageText text={turn.text} />
          </div>
        )}
        {files.length > 0 && <TurnAttachments attachments={files} />}
      </div>
    </li>
  );
}
