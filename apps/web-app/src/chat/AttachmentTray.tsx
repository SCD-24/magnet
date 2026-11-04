import { useRef, type ChangeEvent } from 'react';
import { FileIcon } from '../files/icons';
import { overModelLimit } from './attachmentLimits';
import type { Tray, TrayItem } from './useAttachments';

const PAPERCLIP =
  'M13 7.5 7.8 12.7a3 3 0 0 1-4.3-4.3l5.6-5.6a2 2 0 0 1 2.9 2.9L6.4 11.3a1 1 0 0 1-1.5-1.4L10 4.8';

/** Id of the line stating the limits, which describes the attach button. */
export const LIMITS_ID = 'composer-limits';

/** Props of AttachButton. */
export interface AttachButtonProps {
  onFiles: (files: File[]) => void;
  disabled: boolean;
}

function Paperclip() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path d={PAPERCLIP} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function takeFiles(event: ChangeEvent<HTMLInputElement>, onFiles: (files: File[]) => void): void {
  onFiles(Array.from(event.currentTarget.files ?? []));
  event.currentTarget.value = '';
}

/**
 * Button that opens the file picker; the keyboard equivalent of dropping files on the composer.
 * @param props - callback and disabled flag.
 * @returns the button and its hidden input.
 */
export function AttachButton({ onFiles, disabled }: AttachButtonProps) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        className="button composer-attach"
        aria-label="Attach files"
        aria-describedby={LIMITS_ID}
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        <Paperclip />
      </button>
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

function TrayFile({ item, onRemove }: { item: TrayItem; onRemove: () => void }) {
  const { name, previewUrl, ref, size, loaded } = item;
  return (
    <li className="composer-file">
      {previewUrl ? (
        <img className="composer-file-thumb" src={previewUrl} alt={`Preview of ${name}`} />
      ) : (
        <FileIcon />
      )}
      <span className="composer-file-name">{name}</span>
      {overModelLimit(item) && (
        <span className="composer-file-note">Too large for the model to see</span>
      )}
      {!ref && <progress max={size || 1} value={loaded} aria-label={`Uploading ${name}`} />}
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

/**
 * The files going with the next message, and why any were refused. Only allowlisted raster images
 * get a thumbnail, and a thumbnail is never a link: every other file is a name chip.
 * @param props - the tray.
 * @returns the list and notices, or nothing while both are empty.
 */
export function AttachmentTray({ tray }: { tray: Tray }) {
  return (
    <>
      {tray.notices.length > 0 && (
        <div className="composer-notice" role="alert">
          {tray.notices.map((notice) => (
            <p key={notice}>{notice}</p>
          ))}
        </div>
      )}
      {tray.items.length > 0 && (
        <ul className="composer-tray" aria-label="Attached files">
          {tray.items.map((item) => (
            <TrayFile key={item.id} item={item} onRemove={() => tray.remove(item.id)} />
          ))}
        </ul>
      )}
    </>
  );
}
