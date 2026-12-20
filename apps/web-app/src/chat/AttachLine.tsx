import { Paperclip } from './AttachmentTray';
import { ATTACH_LABEL } from './AttachInline';
import { useAttachPicker } from './ChatDropScope';

export const EMPTY_CHAT_ATTACH = 'Agents can read files you attach.';

export const EMPTY_ROOM_ATTACH = 'Agents in this room can read files you attach.';

export function AttachLine({ text }: { text: string }) {
  const picker = useAttachPicker();
  if (!picker) return null;
  return (
    <div className="empty-chat-attach">
      <p>{text}</p>
      <button
        type="button"
        className="button button-sm"
        aria-disabled={picker.blocked ? true : undefined}
        onClick={picker.open}
      >
        <Paperclip />
        {ATTACH_LABEL}
      </button>
    </div>
  );
}
