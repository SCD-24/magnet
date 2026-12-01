import { useRef, useState, type ChangeEvent, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { FileIcon } from '../files/icons';
import { AttachTip } from './AttachTip';
import { FILES_BLOCKED_ID, type FilesBlock } from './filesBlock';
import { overModelLimit } from './attachmentLimits';
import { pasteLabel, PasteViewer, ViewPasteButton } from './PasteViewer';
import type { Tray, TrayItem } from './useAttachments';

const PAPERCLIP =
  'M13 7.5 7.8 12.7a3 3 0 0 1-4.3-4.3l5.6-5.6a2 2 0 0 1 2.9 2.9L6.4 11.3a1 1 0 0 1-1.5-1.4L10 4.8';

/** Id of the line stating the limits, which describes the attach button. */
export const LIMITS_ID = 'composer-limits';

/** Props of AttachButton. */
export interface AttachButtonProps {
  onFiles: (files: File[]) => void;
  disabled: boolean;
  /** Says files are refused now; the button stays focusable (aria-disabled) and opens no picker. */
  block?: Pick<FilesBlock, 'command' | 'refuse' | 'note'>;
}

const PAPERCLIP_SIZE = 16;

/**
 * The paperclip icon, decorative.
 * @param props - the size in pixels (16 by default).
 * @returns the icon.
 */
export function Paperclip({ size = PAPERCLIP_SIZE }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path d={PAPERCLIP} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function takeFiles(event: ChangeEvent<HTMLInputElement>, onFiles: (files: File[]) => void): void {
  onFiles(Array.from(event.currentTarget.files ?? []));
  event.currentTarget.value = '';
}

/** The button's description (the limits, and the refusal while one shows) and its refused state. */
function stateOf(block: AttachButtonProps['block']) {
  const described = block?.note ? LIMITS_ID + ' ' + FILES_BLOCKED_ID : LIMITS_ID;
  return { 'aria-describedby': described, 'aria-disabled': block?.command ? true : undefined };
}

const BUTTON = {
  type: 'button',
  className: 'button composer-attach',
  'aria-label': 'Attach files',
} as const;

/**
 * Button that opens the file picker; the keyboard equivalent of dropping files on the chat. A
 * tooltip says agents can read the files. It is hidden from screen readers: the button's
 * description (the limits line) says the same.
 * @param props - callback and disabled flag.
 * @returns the button, its tooltip and its hidden input.
 */
export function AttachButton({ onFiles, disabled, block }: AttachButtonProps) {
  const input = useRef<HTMLInputElement>(null);
  const open = (): void => (block?.command ? block.refuse() : input.current?.click());
  return (
    <>
      <AttachTip blocked={block?.command !== undefined}>
        <button {...BUTTON} {...stateOf(block)} disabled={disabled} onClick={open}>
          <Paperclip />
        </button>
      </AttachTip>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        data-testid="composer-file-input"
        onChange={(event) => takeFiles(event, onFiles)}
      />
    </>
  );
}

function Thumb({ name, url }: { name: string; url?: string }) {
  if (!url) return <FileIcon />;
  return <img className="composer-file-thumb" src={url} alt={`Preview of ${name}`} />;
}

interface TrayFileProps {
  item: TrayItem;
  onRemove: () => void;
  /** Opens the text of a paste chip. */
  onView: () => void;
}

/** What the chip says about the size of an image, if anything. */
function noteOf({ shrink, ...file }: TrayItem): string | undefined {
  if (shrink === 'working') return 'Making it smaller for the model…';
  if (shrink === 'done') return 'Made smaller for the model';
  return overModelLimit(file) ? 'Too large for the model to see' : undefined;
}

function TrayFile({ item, onRemove, onView }: TrayFileProps) {
  const { name, previewUrl, ref, size, loaded, paste } = item;
  return (
    <li className="composer-file" aria-label={paste && pasteLabel(paste)}>
      <Thumb name={name} url={previewUrl} />
      <span className="composer-file-name">{name}</span>
      {noteOf(item) && <span className="composer-file-note">{noteOf(item)}</span>}
      {!ref && <progress max={size || 1} value={loaded} aria-label={`Uploading ${name}`} />}
      {paste && <ViewPasteButton paste={paste} onView={onView} />}
      <button
        type="button"
        className="composer-file-remove"
        aria-label={`Remove ${name}`}
        onClick={onRemove}
      >
        <span aria-hidden="true">×</span>
      </button>
    </li>
  );
}

/** Which paste is open, and how to open and close it. */
function usePasteViewing(tray: Tray, messageBox: RefObject<HTMLTextAreaElement | null>) {
  const [viewed, setViewed] = useState<TrayItem>();
  const close = (): void => {
    // The dialog restores focus as it unmounts; a chip that failed meanwhile cannot take it.
    flushSync(() => setViewed(undefined));
    if (!tray.items.some((item) => item.id === viewed?.id)) messageBox.current?.focus();
  };
  const remove = (item: TrayItem): void => {
    tray.remove(item.id);
    if (item.paste) messageBox.current?.focus();
  };
  return { viewed, view: setViewed, close, remove };
}

/** Props of AttachmentTray. */
export interface AttachmentTrayProps {
  tray: Tray;
  /** The message box, which takes focus when a paste chip is removed. */
  messageBox: RefObject<HTMLTextAreaElement | null>;
}

/** What a screen reader hears about the tray: how many files it holds; nothing while it is empty. */
export function attachedText(count: number): string {
  if (count === 0) return '';
  return count === 1 ? '1 file attached.' : `${String(count)} files attached.`;
}

function Notices({ notices }: { notices: string[] }) {
  if (notices.length === 0) return null;
  return (
    <div className="composer-notice" role="alert">
      {notices.map((notice) => (
        <p key={notice}>{notice}</p>
      ))}
    </div>
  );
}

/**
 * The files going with the next message, and why any were refused. Only allowlisted raster images
 * get a thumbnail, and a thumbnail is never a link: every other file is a name chip. A paste chip
 * can also open its text.
 * @param props - the tray and the message box.
 * @returns the list, notices and open paste, or nothing while all are empty.
 */
export function AttachmentTray({ tray, messageBox }: AttachmentTrayProps) {
  const { viewed, view, close, remove } = usePasteViewing(tray, messageBox);
  return (
    <>
      <Notices notices={tray.notices} />
      {/* aria-live, not role="status": the composer's own status region stays the only one. */}
      <p className="visually-hidden" aria-live="polite">
        {attachedText(tray.items.length)}
      </p>
      {tray.items.length > 0 && (
        <ul className="composer-tray" aria-label="Attached files">
          {tray.items.map((item) => (
            <TrayFile
              key={item.id}
              item={item}
              onRemove={() => remove(item)}
              onView={() => view(item)}
            />
          ))}
        </ul>
      )}
      {viewed?.paste && <PasteViewer paste={viewed.paste} onClose={close} />}
    </>
  );
}
