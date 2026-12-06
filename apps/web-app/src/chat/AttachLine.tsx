import { Paperclip } from './AttachmentTray';
import { ATTACH_LABEL } from './AttachInline';
import { useAttachPicker } from './ChatDropScope';

/** The sentence under the prompts of a new 1:1 chat. */
export const EMPTY_CHAT_ATTACH = 'Agents can read files you attach.';

/** The sentence under the prompts of a new room. */
export const EMPTY_ROOM_ATTACH = 'Agents in this room can read files you attach.';

/**
 * A sentence and an Attach file button for an empty chat or room, so a first-time user finds how
 * to give the agent a file without hunting for the paperclip. It opens the same picker as the
 * reply button and `/attach`. Without a composer that takes files (no chat around it, archived)
 * nothing shows: a sentence pointing at a missing button would only confuse.
 * @param props - the sentence to show.
 * @returns the line, or nothing.
 */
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
