import { useRef, useState, type CSSProperties, type FormEvent } from 'react';
import type { SharedFile } from '@magnet/api-contract';
import { SettingsModal } from '../account/SettingsModal';
import { ApiError, isUnauthorized } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { describeFileError } from './actions';
import { canMoveInto } from './folderRules';
import { folderTree, joinPath, wouldVanish } from './folders';
import type { FileEntry, FolderNames } from './folders';
import { MOVE_EXISTS, STALE_FILE, UPLOADS_WARNING, VANISH, newLocation } from './manageText';

const CANCEL_ID = 'move-dialog-cancel';
const ROOT_LABEL = 'Shared files';
const LIST_LABEL_ID = 'move-dest-label';
const HTTP_CONFLICT = 409;
const HTTP_PRECONDITION_FAILED = 412;
const UPLOADS_PREFIX = 'uploads/';

/** Props of MoveFileDialog. */
export interface MoveFileDialogProps {
  entry: FileEntry;
  /** Every file of the shared folder. */
  files: readonly SharedFile[];
  /** Display names of the agents and rooms, for the folder list. */
  names: FolderNames;
  api: Pick<SharedFilesApi, 'moveSharedFile'>;
  onUnauthorized: () => void;
  onClose: () => void;
  /** Called after a failed move so the list can refresh. */
  onFailed: () => void;
  onDone: (destFolder: string) => void;
}

interface Dest {
  path: string;
  name: string;
  depth: number;
}

function parentOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf('/'), 0));
}

/** Root followed by every folder the file may be moved into. */
function destinations(files: readonly SharedFile[], names: FolderNames): Dest[] {
  const folders = folderTree(files, names).filter((node) => canMoveInto(node.path));
  return [{ path: '', name: ROOT_LABEL, depth: 0 }, ...folders];
}

/** One radio of the destination list. */
function DestOption(props: {
  dest: Dest;
  current: boolean;
  selected: boolean;
  onPick: () => void;
}) {
  const { dest, current, selected } = props;
  const style = { '--dest-depth': dest.depth } as CSSProperties;
  return (
    <label className={selected ? 'files-dest files-dest-selected' : 'files-dest'} style={style}>
      <input
        type="radio"
        name="move-destination"
        checked={selected}
        disabled={current}
        onChange={props.onPick}
      />
      <span>{dest.name}</span>
      {current && <span className="files-dest-note"> (current folder)</span>}
      {selected && <span className="files-dest-check"> ✓ selected</span>}
    </label>
  );
}

/** Message and follow-up for a failed move. */
function failureOf(e: unknown): { text: string; refresh: boolean } {
  const status = e instanceof ApiError ? e.status : 0;
  if (status === HTTP_CONFLICT) return { text: MOVE_EXISTS, refresh: false };
  const stale = status === HTTP_PRECONDITION_FAILED;
  return { text: stale ? STALE_FILE : describeFileError(e, 'move file'), refresh: true };
}

/** Selection, busy flag, failure text and the move call. */
function useMove(props: MoveFileDialogProps) {
  const [dest, setDest] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sending = useRef(false);
  const fail = (e: unknown): void => {
    sending.current = false;
    setBusy(false);
    if (isUnauthorized(e)) return props.onUnauthorized();
    const { text, refresh } = failureOf(e);
    setError(text);
    if (refresh) props.onFailed();
  };
  const submit = (): void => {
    if (dest === null || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    const { entry, api } = props;
    const to = joinPath(dest, entry.name);
    api.moveSharedFile(entry.path, to, entry.file.version).then(() => props.onDone(dest), fail);
  };
  return { dest, setDest, busy, error, submit };
}

/** The radio group of destinations. */
function DestList(props: {
  files: readonly SharedFile[];
  names: FolderNames;
  home: string;
  selected: string | null;
  onPick: (path: string) => void;
}) {
  return (
    <div role="radiogroup" aria-labelledby={LIST_LABEL_ID} className="files-dest-list">
      {destinations(props.files, props.names).map((dest) => (
        <DestOption
          key={dest.path}
          dest={dest}
          current={dest.path === props.home}
          selected={props.selected === dest.path}
          onPick={() => props.onPick(dest.path)}
        />
      ))}
    </div>
  );
}

/** Cancel and Move buttons. */
function Actions(props: { disabled: boolean; onClose: () => void }) {
  return (
    <div className="new-agent-actions">
      <button id={CANCEL_ID} type="button" className="button" onClick={props.onClose}>
        Cancel
      </button>
      <button type="submit" className="button button-primary" disabled={props.disabled}>
        Move
      </button>
    </div>
  );
}

/** Destination list, live preview and the notes about the move. */
function Choice(p: {
  props: MoveFileDialogProps;
  dest: string | null;
  onPick: (path: string) => void;
}) {
  const { entry, files, names } = p.props;
  const home = parentOf(entry.path);
  return (
    <>
      <p id={LIST_LABEL_ID}>Destination folder</p>
      <DestList files={files} names={names} home={home} selected={p.dest} onPick={p.onPick} />
      <p aria-live="polite" className="files-dest-preview">
        {p.dest === null ? '' : newLocation(joinPath(p.dest, entry.name))}
      </p>
      {wouldVanish(files, home, [entry.path]) && <p className="settings-help">{VANISH}</p>}
      {entry.path.startsWith(UPLOADS_PREFIX) && <p className="settings-help">{UPLOADS_WARNING}</p>}
    </>
  );
}

/**
 * Modal that moves one file into another folder, chosen from a radio list.
 * @param props - the row, the file list, the api and callbacks.
 * @returns the modal.
 */
export function MoveFileDialog(props: MoveFileDialogProps) {
  const m = useMove(props);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    m.submit();
  };
  return (
    <SettingsModal
      title={`Move ${props.entry.name}`}
      closeLabel="Close"
      className="new-agent-modal"
      initialFocus={`#${CANCEL_ID}`}
      onClose={props.onClose}
    >
      <form className="new-agent" aria-busy={m.busy} onSubmit={submit}>
        <Choice props={props} dest={m.dest} onPick={m.setDest} />
        <p role="alert" className="field-error">
          {m.error}
        </p>
        <Actions disabled={m.dest === null || m.busy} onClose={props.onClose} />
      </form>
    </SettingsModal>
  );
}
