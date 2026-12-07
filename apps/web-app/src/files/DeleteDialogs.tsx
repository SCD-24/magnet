import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { SharedFile } from '@magnet/api-contract';
import { SettingsModal } from '../account/SettingsModal';
import { isUnauthorized } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { describeFileError } from './actions';
import { BatchDeleteStatus, useBatchDelete } from './batchDelete';
import {
  AGENT_FOLDER,
  CANNOT_UNDO,
  ROOM_FOLDER,
  VANISH,
  deleteFileTitle,
  deleteItemsTitle,
  fileCountText,
  selectionFacts,
} from './manageText';
import {
  AGENTS_FOLDER,
  ROOMS_FOLDER,
  entryLabel,
  filesUnder,
  visibleCount,
  wouldVanish,
} from './folders';
import type { Entry, FileEntry, FolderEntry } from './folders';
import { deletePlan } from './selection';

const CANCEL_ID = 'delete-dialog-cancel';

/** Props shared by the delete dialogs. */
interface CommonProps {
  api: Pick<SharedFilesApi, 'deleteSharedFile' | 'batchDeleteSharedFiles'>;
  /** Every file of the shared folder. */
  files: readonly SharedFile[];
  onUnauthorized: () => void;
  onClose: () => void;
  /** Called after a failed delete so the list can refresh. */
  onFailed: () => void;
}

/** Props of DeleteFileDialog. */
export interface DeleteFileDialogProps extends CommonProps {
  entry: FileEntry;
  onDone: () => void;
}

/** Props of DeleteFolderDialog. */
export interface DeleteFolderDialogProps extends CommonProps {
  entry: FolderEntry;
  /** Called with the number of files deleted. */
  onDone: (deleted: number) => void;
}

function parentOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf('/'), 0));
}

/** Cancel/Close and Delete buttons. */
function Buttons(props: {
  busy: boolean;
  onClose: () => void;
  closeLabel: string;
  canDelete: boolean;
}) {
  return (
    <div className="new-agent-actions">
      <button
        id={CANCEL_ID}
        type="button"
        className="button"
        disabled={props.busy}
        onClick={props.onClose}
      >
        {props.closeLabel}
      </button>
      {props.canDelete && (
        <button type="submit" className="button button-danger" disabled={props.busy}>
          Delete
        </button>
      )}
    </div>
  );
}

/** Shell of both dialogs. */
function Shell(props: {
  title: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: () => void;
  children: ReactNode;
}) {
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    props.onSubmit();
  };
  return (
    <SettingsModal
      title={props.title}
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${CANCEL_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" aria-busy={props.busy} onSubmit={submit}>
        {props.children}
      </form>
    </SettingsModal>
  );
}

/** Busy flag, failure text and the submit handler of the file delete. */
function useFileDelete(props: DeleteFileDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const fail = (e: unknown): void => {
    sending.current = false;
    setBusy(false);
    if (isUnauthorized(e)) return props.onUnauthorized();
    setError(describeFileError(e, 'delete the file'));
    props.onFailed();
  };
  const submit = (): void => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    props.api.deleteSharedFile(props.entry.path, props.entry.file.version).then(props.onDone, fail);
  };
  return { busy, error, submit };
}

/**
 * Modal that confirms deleting one file, at the version the list showed.
 * @param props - the row, the file list, the api and callbacks.
 * @returns the modal.
 */
export function DeleteFileDialog(props: DeleteFileDialogProps) {
  const { entry, files } = props;
  const s = useFileDelete(props);
  const vanish = wouldVanish(files, parentOf(entry.path), [entry.path]);
  return (
    <Shell
      title={deleteFileTitle(entry.name)}
      busy={s.busy}
      onClose={props.onClose}
      onSubmit={s.submit}
    >
      <p className="settings-help">{CANNOT_UNDO}</p>
      {vanish && <p className="settings-help">{VANISH}</p>}
      <p role="alert" className="field-error">
        {s.error}
      </p>
      <Buttons busy={s.busy} onClose={props.onClose} closeLabel="Cancel" canDelete />
    </Shell>
  );
}

/** Facts about the folder shown above the buttons. */
function FolderFacts(props: { entry: FolderEntry; files: readonly SharedFile[] }) {
  const { entry } = props;
  const agent = entry.path === AGENTS_FOLDER || entry.path.startsWith(`${AGENTS_FOLDER}/`);
  const room = entry.path === ROOMS_FOLDER || entry.path.startsWith(`${ROOMS_FOLDER}/`);
  return (
    <>
      <p className="settings-help">{fileCountText(visibleCount(props.files, entry.path))}</p>
      {agent && <p className="settings-help">{AGENT_FOLDER}</p>}
      {room && <p className="settings-help">{ROOM_FOLDER}</p>}
      <p className="settings-help">{CANNOT_UNDO}</p>
    </>
  );
}

/**
 * Modal that confirms deleting a folder and every file below it, through the batch delete.
 * @param props - the row, the file list, the api and callbacks.
 * @returns the modal.
 */
export function DeleteFolderDialog(props: DeleteFolderDialogProps) {
  const { entry, files } = props;
  const targets = filesUnder(files, entry.path);
  const s = useBatchDelete(props, targets);
  return (
    <Shell
      title={`Delete ${entryLabel(entry)}?`}
      busy={s.busy}
      onClose={props.onClose}
      onSubmit={s.submit}
    >
      <FolderFacts entry={entry} files={files} />
      <BatchDeleteStatus state={s} total={targets.length} />
      <Buttons
        busy={s.busy}
        onClose={props.onClose}
        closeLabel={s.failed ? 'Close' : 'Cancel'}
        canDelete={!s.failed}
      />
    </Shell>
  );
}

/** Props of BulkDeleteDialog. */
export interface BulkDeleteDialogProps extends CommonProps {
  /** The selected rows. */
  entries: readonly Entry[];
  /** The folder shown, for the vanish warning. */
  folder: string;
  /** Called with the number of files deleted. */
  onDone: (deleted: number) => void;
}

/**
 * Modal that confirms deleting the selected rows, folders expanded to every file below them,
 * through the batch delete; files left behind are listed with the reason.
 * @param props - the selected rows, the file list, the api and callbacks.
 * @returns the modal.
 */
export function BulkDeleteDialog(props: BulkDeleteDialogProps) {
  const { entries, files } = props;
  const plan = deletePlan(files, entries);
  const s = useBatchDelete(props, plan.targets);
  const paths = plan.targets.map((target) => target.path);
  return (
    <Shell
      title={deleteItemsTitle(entries.length)}
      busy={s.busy}
      onClose={props.onClose}
      onSubmit={s.submit}
    >
      <p className="settings-help">{selectionFacts(plan.files, plan.folders, plan.visible)}</p>
      <p className="settings-help">{CANNOT_UNDO}</p>
      {wouldVanish(files, props.folder, paths) && <p className="settings-help">{VANISH}</p>}
      <BatchDeleteStatus state={s} total={plan.targets.length} />
      <Buttons
        busy={s.busy}
        onClose={props.onClose}
        closeLabel={s.failed ? 'Close' : 'Cancel'}
        canDelete={!s.failed}
      />
    </Shell>
  );
}
