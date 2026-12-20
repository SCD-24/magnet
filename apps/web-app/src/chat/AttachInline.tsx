import type { ReactNode } from 'react';
import { Paperclip } from './AttachmentTray';
import { useAttachPicker } from './ChatDropScope';

export const ATTACH_HREF = 'magnet://upload';

export const ATTACH_LABEL = 'Attach file';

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
