import { isAttachmentOnly, type Turn } from './chatTypes';
import { MessageText } from './MessageText';
import { TurnAttachments } from './TurnAttachments';

export const SIDE_QUESTION_LABEL = 'Side question';

function turnClass(turn: Turn): string {
  const extra = [turn.side ? ' turn-side' : '', turn.inherited ? ' turn-inherited' : ''];
  return `turn turn-user${extra.join('')}`;
}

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
