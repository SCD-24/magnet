import { useState } from 'react';
import type { AttachmentRef } from '../api';
import { saveFile } from '../files/download';
import type { SharedFilesApi } from '../sharedFilesApi';
import { attachmentLabel } from './chatTypes';
import { isImageType, useSharedImage } from './SharedImage';
import { useSharedImageAccess } from './sharedImageContext';

/** Alt text of a thumbnail whose file has no usable name. */
const GENERIC_ALT = 'Attached image';
const CHIP_FALLBACK = 'Attachment';

/** Saves the file through the browser's download flow; `failed` is true after a failed attempt. */
function useDownload(api: SharedFilesApi, path: string): { run: () => void; failed: boolean } {
  const [failed, setFailed] = useState(false);
  const run = (): void => {
    setFailed(false);
    api.downloadSharedFile(path).then(saveFile, () => setFailed(true));
  };
  return { run, failed };
}

function Failure({ failed }: { failed: boolean }) {
  return failed ? <span role="alert">Download failed</span> : null;
}

function Chip({ api, file }: { api: SharedFilesApi; file: AttachmentRef }) {
  const { run, failed } = useDownload(api, file.path);
  const label = attachmentLabel(file);
  return (
    <>
      <button type="button" className="attachment-chip" onClick={run}>
        <span className="attachment-name">{label || CHIP_FALLBACK}</span>
      </button>
      <Failure failed={failed} />
    </>
  );
}

function Thumb({ api, file }: { api: SharedFilesApi; file: AttachmentRef }) {
  // A deleted upload is final, so unlike an agent's fresh file it is not retried.
  const state = useSharedImage(api, file.path, 0);
  const { run, failed } = useDownload(api, file.path);
  if (state?.kind !== 'image') return <Chip api={api} file={file} />;
  return (
    <>
      <button type="button" className="attachment-thumb" onClick={run}>
        <img src={state.url} alt={attachmentLabel(file) || GENERIC_ALT} />
      </button>
      <Failure failed={failed} />
    </>
  );
}

function Attachment({ file }: { file: AttachmentRef }) {
  const access = useSharedImageAccess();
  if (!access)
    return <span className="attachment-name">{attachmentLabel(file) || CHIP_FALLBACK}</span>;
  // The ref's type is client-supplied: only an allowlisted one is fetched for embedding, and the
  // fetched blob's own type is checked again before it becomes an object URL.
  if (isImageType(file.mediaType)) return <Thumb api={access.api} file={file} />;
  return <Chip api={access.api} file={file} />;
}

/**
 * The files sent with a user message: allowlisted images (png, jpeg, gif, webp) as thumbnails,
 * everything else as download chips. Names render as plain text and never form a link.
 * @param props - the turn's attachments.
 * @returns the list of attachments.
 */
export function TurnAttachments({ attachments }: { attachments: AttachmentRef[] }) {
  return (
    <ul className="turn-attachments" aria-label="Attachments">
      {attachments.map((file) => (
        <li key={`${file.path}@${String(file.version)}`} className="turn-attachment">
          <Attachment file={file} />
        </li>
      ))}
    </ul>
  );
}
