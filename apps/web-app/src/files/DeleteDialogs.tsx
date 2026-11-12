import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { SharedFile } from '@magnet/api-contract';
import { SettingsModal } from '../account/SettingsModal';
import { isUnauthorized } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { describeFileError } from './actions';
import { runDeletes } from './runDeletes';
import {
  AGENT_FOLDER,
  CANNOT_UNDO,
  MAX_FOLDER_FILES,
  STALE_FILE,
  TOO_MANY,
  VANISH,
  deleteFileTitle,
  fileCountText,
  partial,
  progress,
} from './manageText';
import { AGENTS_FOLDER, filesUnder, visibleCount, wouldVanish } from './folders';
import type { FileEntry, FolderEntry } from './folders';

const CANCEL_ID = 'delete-dialog-cancel';
const HTTP_PRECONDITION_FAILED = 412;

/** Props shared by both delete dialogs. */
interface CommonProps {
  api: Pick<SharedFilesApi, 'deleteSharedFile'>;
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

function isStale(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === HTTP_PRECONDITION_FAILED;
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

/** State and submit handler of the folder delete. */
function useFolderDelete(props: DeleteFolderDialogProps, targets: SharedFile[]) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(0);
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);
  const sending = useRef(false);
  const submit = (): void => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    void runDeletes(props.api, targets, setDone).then(({ deleted, error: e }) => {
      setBusy(false);
      if (e === undefined) return props.onDone(deleted);
      setFailed(true);
      if (isUnauthorized(e)) return props.onUnauthorized();
      const stale = isStale(e) ? ` ${STALE_FILE}` : '';
      setError(`${partial(deleted, targets.length - deleted)}${stale}`);
      props.onFailed();
    });
  };
  return { busy, done, error, failed, submit };
}

/** Facts about the folder shown above the buttons. */
function FolderFacts(props: {
  entry: FolderEntry;
  files: readonly SharedFile[];
  tooMany: boolean;
}) {
  const { entry } = props;
  const agent = entry.path === AGENTS_FOLDER || entry.path.startsWith(`${AGENTS_FOLDER}/`);
  return (
    <>
      <p className="settings-help">{fileCountText(visibleCount(props.files, entry.path))}</p>
      {agent && <p className="settings-help">{AGENT_FOLDER}</p>}
      <p className="settings-help">{props.tooMany ? TOO_MANY : CANNOT_UNDO}</p>
    </>
  );
}

/** The polite progress line and the alert line of the folder dialog. */
function FolderStatus(p: { text: string; error: string }) {
  return (
    <>
      <p aria-live="polite" className="settings-help">
        {p.text}
      </p>
      <p role="alert" className="field-error">
        {p.error}
      </p>
    </>
  );
}

/**
 * Modal that confirms deleting a folder and every file below it, one file at a time.
 * @param props - the row, the file list, the api and callbacks.
 * @returns the modal.
 */
export function DeleteFolderDialog(props: DeleteFolderDialogProps) {
  const { entry, files } = props;
  const targets = filesUnder(files, entry.path);
  const tooMany = targets.length > MAX_FOLDER_FILES;
  const s = useFolderDelete(props, targets);
  return (
    <Shell
      title={`Delete ${entry.name}?`}
      busy={s.busy}
      onClose={props.onClose}
      onSubmit={s.submit}
    >
      <FolderFacts entry={entry} files={files} tooMany={tooMany} />
      <FolderStatus text={s.busy ? progress(s.done, targets.length) : ''} error={s.error} />
      <Buttons
        busy={s.busy}
        onClose={props.onClose}
        closeLabel={tooMany || s.failed ? 'Close' : 'Cancel'}
        canDelete={!tooMany && !s.failed}
      />
    </Shell>
  );
}
