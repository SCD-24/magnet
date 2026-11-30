import { useEffect, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { SettingsModal } from '../account/SettingsModal';
import type { PasteStats } from './useAttachments';

function counted(count: number, unit: string): string {
  return `${count.toLocaleString('en-US')} ${unit}${count === 1 ? '' : 's'}`;
}

/**
 * Accessible name of a paste chip.
 * @param paste - the size of the pasted text.
 * @returns for example 'Pasted text, 12,340 characters, 210 lines'.
 */
export function pasteLabel({ characters, lines }: PasteStats): string {
  return `Pasted text, ${counted(characters, 'character')}, ${counted(lines, 'line')}`;
}

/**
 * Button of a paste chip that opens its text. It takes focus on click (not every browser does that
 * itself), so closing the dialog returns focus here.
 * @param props - the paste and the open callback.
 * @returns the button.
 */
export function ViewPasteButton({ paste, onView }: { paste: PasteStats; onView: () => void }) {
  const onClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.currentTarget.focus();
    onView();
  };
  return (
    <button
      type="button"
      className="composer-file-view"
      aria-label={`View ${pasteLabel(paste)}`}
      aria-haspopup="dialog"
      onClick={onClick}
    >
      View
    </button>
  );
}

/** Takes Escape before any other handler, so it closes this dialog and does nothing else. */
function useOwnEscape(onClose: () => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
}

/**
 * Read-only dialog with the pasted text, shown as plain text in a scrolling box. It is rendered on
 * the body, outside the composer form.
 * @param props - the paste and the close callback.
 * @returns the dialog.
 */
export function PasteViewer({ paste, onClose }: { paste: PasteStats; onClose: () => void }) {
  useOwnEscape(onClose);
  return createPortal(
    <SettingsModal
      title="Pasted text"
      closeLabel="Close"
      className="paste-viewer"
      onClose={onClose}
    >
      <textarea
        className="paste-viewer-text"
        aria-label={pasteLabel(paste)}
        readOnly
        spellCheck={false}
        value={paste.text}
      />
    </SettingsModal>,
    document.body,
  );
}
