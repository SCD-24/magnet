import type { ReactNode } from 'react';
import { Paperclip } from './AttachmentTray';
import { useAttachPicker } from './ChatDropScope';

/** The one link an agent writes to ask for a file: `[Attach file](magnet://upload)`. */
export const ATTACH_HREF = 'magnet://upload';

/** The button's label. Fixed here: the link text the agent wrote is never shown on a control. */
export const ATTACH_LABEL = 'Attach file';

/**
 * A button that opens the file picker of this chat's composer. Without a composer that takes
 * files (no chat around the reply, an archived chat) a button would do nothing, so the link text
 * shows as plain text instead. The agent cannot attach or send anything by it: the user picks the
 * file and presses Send.
 * @param props - the link text, shown when there is no button.
 * @returns the button, or the link text.
 */
export function AttachInline({ children }: { children?: ReactNode }) {
  const picker = useAttachPicker();
  if (!picker) return <>{children}</>;
  return (
    <button
      type="button"
      className="button button-sm md-attach"
      aria-disabled={picker.blocked ? true : undefined}
      onClick={picker.open}
    >
      <Paperclip />
      {ATTACH_LABEL}
    </button>
  );
}
