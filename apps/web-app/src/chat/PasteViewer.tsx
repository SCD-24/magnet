import { useEffect, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { SettingsModal } from '../account/SettingsModal';
import type { PasteStats } from './useAttachments';

function counted(count: number, unit: string): string {
  return `${count.toLocaleString('en-US')} ${unit}${count === 1 ? '' : 's'}`;
}

export function pasteLabel({ characters, lines }: PasteStats): string {
  return `Pasted text, ${counted(characters, 'character')}, ${counted(lines, 'line')}`;
}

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
