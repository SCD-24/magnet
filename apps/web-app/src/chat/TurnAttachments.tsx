import { useState } from 'react';
import type { AttachmentRef } from '../api';
import { saveFile } from '../files/download';
import type { SharedFilesApi } from '../sharedFilesApi';
import { attachmentLabel } from './chatTypes';
import { ViewableImage } from './ImageViewer';
import { isImageType, useSharedImage } from './SharedImage';
import { useSharedImageAccess } from './sharedImageContext';

const GENERIC_ALT = 'Attached image';
const CHIP_FALLBACK = 'Attachment';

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
  const state = useSharedImage(api, file.path, 0);
  if (state?.kind !== 'image') return <Chip api={api} file={file} />;
  const label = attachmentLabel(file);
  return (
    <ViewableImage
      url={state.url}
      alt={label || GENERIC_ALT}
      name={label}
      className="attachment-thumb"
    />
  );
}

function Attachment({ file }: { file: AttachmentRef }) {
  const access = useSharedImageAccess();
  if (!access)
    return <span className="attachment-name">{attachmentLabel(file) || CHIP_FALLBACK}</span>;
  if (isImageType(file.mediaType)) return <Thumb api={access.api} file={file} />;
  return <Chip api={access.api} file={file} />;
}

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
