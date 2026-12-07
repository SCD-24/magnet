import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import type { SharedFile } from '@magnet/api-contract';
import type { RowAction } from './actions';
import { folderExists, folderLabel, nearestFolder, type Entry, type FolderNames } from './folders';
import { deletedStatus, itemsDeletedStatus, movedStatus } from './manageText';

const ROOT_NAME = 'Shared files';

/** The open dialog; null when none is open. */
export type Dialog = { type: 'new-folder' } | RowAction | null;

/** Inputs of {@link useFileActions}. */
export interface FileActionsDeps {
  files: readonly SharedFile[];
  refresh: () => void;
  folder: string;
  setFolder: (folder: string) => void;
  tableRef: RefObject<HTMLTableElement | null>;
  /** Display names of the agents and rooms, for the status line. */
  names: FolderNames;
}

/** Display name of a destination folder path; '' is the root. */
function destName(dest: string, names: FolderNames): string {
  return dest === '' ? ROOT_NAME : folderLabel(dest, names);
}

function rowButtons(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-row-key]'));
}

/**
 * Row keys to try for focus once `paths` are gone: the first row after the first removed one that
 * stays, then the row before it.
 */
function neighbourKeys(paths: readonly string[]): string[] {
  const keys = rowButtons().map((button) => button.dataset.rowKey ?? '');
  const index = keys.findIndex((key) => paths.includes(key));
  if (index < 0) return [];
  const after = keys.slice(index).find((key) => !paths.includes(key));
  return [after, keys[index - 1]].filter((key): key is string => key !== undefined);
}

/** After the dialogs close, moves focus to a surviving row or the table, never the page top. */
function useReturnFocus(
  open: boolean,
  pending: MutableRefObject<string[] | null>,
  tableRef: RefObject<HTMLTableElement | null>,
): void {
  useEffect(() => {
    const keys = pending.current;
    if (open || keys === null) return;
    pending.current = null;
    const buttons = rowButtons();
    const found = keys.map((key) => buttons.find((button) => button.dataset.rowKey === key));
    (found.find((button) => button !== undefined) ?? tableRef.current)?.focus();
  }, [open, pending, tableRef]);
}

/** Falls back to the nearest surviving folder when the current one is gone. */
function useFolderFallback({ files, folder, setFolder }: FileActionsDeps): void {
  useEffect(() => {
    if (!folderExists(files, folder)) setFolder(nearestFolder(files, folder));
  }, [files, folder, setFolder]);
}

/** Closes the dialog after a success, sets the status and queues focus and a refresh. */
function useFinish(deps: FileActionsDeps, setDialog: (dialog: Dialog) => void) {
  const [status, setStatus] = useState('');
  const pending = useRef<string[] | null>(null);
  const { refresh } = deps;
  const finish = (message: string, removedPath?: string): void => {
    pending.current = removedPath === undefined ? null : neighbourKeys([removedPath]);
    setStatus(message);
    setDialog(null);
    refresh();
  };
  return { status, setStatus, pending, finish };
}

/**
 * The bulk delete dialog: the selected rows it was opened for, and the rows focus moves to once
 * a delete ran. Cancelling without a delete leaves focus to the dialog's own restore.
 */
function useBulkDialog(
  finish: ReturnType<typeof useFinish>,
  setDialog: (dialog: Dialog) => void,
  refresh: () => void,
) {
  const [bulk, setBulk] = useState<readonly Entry[] | null>(null);
  const keys = useRef<string[]>([]);
  const openBulk = (entries: readonly Entry[]): void => {
    finish.setStatus('');
    setDialog(null);
    keys.current = neighbourKeys(entries.map((entry) => entry.path));
    setBulk(entries);
  };
  const bulkFailed = (): void => {
    finish.pending.current = keys.current;
    refresh();
  };
  const bulkDeleted = (): void => {
    finish.pending.current = keys.current;
    finish.setStatus(itemsDeletedStatus(bulk?.length ?? 0));
    setBulk(null);
    refresh();
  };
  return { bulk, openBulk, closeBulk: () => setBulk(null), bulkFailed, bulkDeleted };
}

/**
 * Dialog state, the polite status line and focus return for the row, folder and bulk actions.
 * @param deps - the file list, refresh, current folder and table ref.
 * @returns the dialog, status and handlers.
 */
export function useFileActions(deps: FileActionsDeps) {
  const [dialog, setDialog] = useState<Dialog>(null);
  const finishing = useFinish(deps, setDialog);
  const { status, setStatus, pending, finish } = finishing;
  const bulk = useBulkDialog(finishing, setDialog, deps.refresh);
  useReturnFocus(dialog !== null || bulk.bulk !== null, pending, deps.tableRef);
  useFolderFallback(deps);
  const close = useCallback(() => setDialog(null), []);
  const open = (next: Dialog): void => {
    setStatus('');
    setDialog(next);
  };
  return {
    ...bulk,
    dialog,
    status,
    close,
    finish,
    moved: (name: string, path: string, dest: string): void =>
      finish(movedStatus(name, destName(dest, deps.names)), path),
    onAction: (action: RowAction): void => open(action),
    openNewFolder: (): void => open({ type: 'new-folder' }),
    deleted: (name: string, path: string): void => finish(deletedStatus(name), path),
  };
}
