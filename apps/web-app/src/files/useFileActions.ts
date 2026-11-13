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
import { folderExists, nearestFolder } from './folders';
import { deletedStatus, movedStatus } from './manageText';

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
}

/** Display name of a destination folder path; '' is the root. */
function destName(dest: string): string {
  return dest === '' ? ROOT_NAME : dest.slice(dest.lastIndexOf('/') + 1);
}

function rowButtons(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-row-key]'));
}

/** Row keys to try for focus once `path` is gone: the next row, then the previous one. */
function neighbourKeys(path: string): string[] {
  const keys = rowButtons().map((button) => button.dataset.rowKey ?? '');
  const index = keys.indexOf(path);
  if (index < 0) return [];
  return [keys[index + 1], keys[index - 1]].filter((key): key is string => key !== undefined);
}

/** After the dialog closes, moves focus to a surviving row or the table, never the page top. */
function useReturnFocus(
  dialog: Dialog,
  pending: MutableRefObject<string[] | null>,
  tableRef: RefObject<HTMLTableElement | null>,
): void {
  useEffect(() => {
    const keys = pending.current;
    if (dialog !== null || keys === null) return;
    pending.current = null;
    const buttons = rowButtons();
    const found = keys.map((key) => buttons.find((button) => button.dataset.rowKey === key));
    (found.find((button) => button !== undefined) ?? tableRef.current)?.focus();
  }, [dialog, pending, tableRef]);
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
    pending.current = removedPath === undefined ? null : neighbourKeys(removedPath);
    setStatus(message);
    setDialog(null);
    refresh();
  };
  return { status, setStatus, pending, finish };
}

/**
 * Dialog state, the polite status line and focus return for the row and folder actions.
 * @param deps - the file list, refresh, current folder and table ref.
 * @returns the dialog, status and handlers.
 */
export function useFileActions(deps: FileActionsDeps) {
  const [dialog, setDialog] = useState<Dialog>(null);
  const { status, setStatus, pending, finish } = useFinish(deps, setDialog);
  useReturnFocus(dialog, pending, deps.tableRef);
  useFolderFallback(deps);
  const close = useCallback(() => setDialog(null), []);
  const open = (next: Dialog): void => {
    setStatus('');
    setDialog(next);
  };
  const moved = (name: string, path: string, dest: string): void =>
    finish(movedStatus(name, destName(dest)), path);
  return {
    dialog,
    status,
    close,
    finish,
    moved,
    onAction: (action: RowAction): void => open(action),
    openNewFolder: (): void => open({ type: 'new-folder' }),
    deleted: (name: string, path: string): void => finish(deletedStatus(name), path),
  };
}
