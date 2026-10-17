import type { Uploads, UploadItem } from './useUploads';
import { formatSize } from './folders';

interface RowProps {
  item: UploadItem;
  /** Version of the file that is there now, when known; enables Replace. */
  existingVersion?: number;
  uploads: Uploads;
}

function statusText(item: UploadItem): string {
  if (item.status === 'done') return 'Uploaded';
  if (item.status === 'uploading') return `${formatSize(item.loaded)} of ${formatSize(item.total)}`;
  return item.message ?? 'Upload failed.';
}

function UploadActions({ item, existingVersion, uploads }: RowProps) {
  return (
    <>
      {item.status === 'exists' && existingVersion !== undefined && (
        <button
          type="button"
          className="button button-sm"
          onClick={() => uploads.replace(item.id, existingVersion)}
        >
          Replace
          <span className="visually-hidden"> {item.name}</span>
        </button>
      )}
      {item.status !== 'uploading' && (
        <button type="button" className="button button-sm" onClick={() => uploads.dismiss(item.id)}>
          Dismiss<span className="visually-hidden"> {item.name}</span>
        </button>
      )}
    </>
  );
}

function UploadRow(props: RowProps) {
  const { item } = props;
  const failed = item.status === 'exists' || item.status === 'error';
  const total = Math.max(item.total, 1);
  return (
    <li className="upload-row" data-status={item.status}>
      <span className="upload-name">{item.name}</span>
      <progress
        className="upload-progress"
        aria-label={`Upload progress for ${item.name}`}
        max={total}
        value={item.status === 'done' ? total : item.loaded}
      />
      <span className="upload-status" role={failed ? 'alert' : undefined}>
        {statusText(item)}
      </span>
      <UploadActions {...props} />
    </li>
  );
}

/** Props of UploadList. */
export interface UploadListProps {
  uploads: Uploads;
  /** Current version of each stored file by path. */
  versions: ReadonlyMap<string, number>;
}

/**
 * Uploads of this session, each with a progress bar.
 * @param props - the upload queue and the stored versions.
 * @returns the list, or nothing while there are no uploads.
 */
export function UploadList({ uploads, versions }: UploadListProps) {
  if (uploads.items.length === 0) return null;
  return (
    <ul className="upload-list" aria-label="Uploads">
      {uploads.items.map((item) => (
        <UploadRow
          key={item.id}
          item={item}
          existingVersion={versions.get(item.path)}
          uploads={uploads}
        />
      ))}
    </ul>
  );
}
