import type { SharedFile } from '@magnet/api-contract';
import type { SharedFilesApi } from '../sharedFilesApi';
import type { RowAction } from './actions';
import { DeleteFileDialog, DeleteFolderDialog } from './DeleteDialogs';
import { entryLabel, joinPath, type FolderNames } from './folders';
import { MoveFileDialog } from './MoveFileDialog';
import { NewFolderDialog } from './NewFolderDialog';
import type { useFileActions } from './useFileActions';

/** Placeholder file that keeps a new folder alive. */
const KEEP_PATH = '/.keep';

/** Props of FileDialogs. */
export interface FileDialogsProps {
  actions: ReturnType<typeof useFileActions>;
  api: SharedFilesApi;
  files: readonly SharedFile[];
  folder: string;
  /** Names of the rows in the current folder. */
  siblingNames: string[];
  /** Display names of the agents and rooms, for the folder labels in the dialogs. */
  names: FolderNames;
  onUnauthorized: () => void;
  refresh: () => void;
}

type Common = Pick<FileDialogsProps, 'api' | 'files' | 'actions' | 'names'> & {
  onUnauthorized: () => void;
  onClose: () => void;
  onFailed: () => void;
};

/** The props every row dialog shares, read from the dialogs' own props. */
function commonOf(props: FileDialogsProps): Common {
  const { actions, api, files, names, refresh, onUnauthorized } = props;
  return { api, files, names, actions, onUnauthorized, onClose: actions.close, onFailed: refresh };
}

/** The dialog of a row action. */
function RowDialog({ action, ...c }: Common & { action: RowAction }) {
  const { actions, ...rest } = c;
  if (action.type === 'move-file') {
    const { entry } = action;
    const onDone = (dest: string): void => actions.moved(entry.name, entry.path, dest);
    return <MoveFileDialog {...rest} entry={entry} onDone={onDone} />;
  }
  const onDone = (): void => actions.deleted(entryLabel(action.entry), action.entry.path);
  if (action.entry.kind === 'file') {
    return <DeleteFileDialog {...rest} entry={action.entry} onDone={onDone} />;
  }
  return <DeleteFolderDialog {...rest} entry={action.entry} onDone={onDone} />;
}

/**
 * Renders whichever file or folder dialog is open.
 * @param props - the actions state, api, file list and callbacks.
 * @returns the dialog, or nothing.
 */
export function FileDialogs(props: FileDialogsProps) {
  const { actions, api, folder, onUnauthorized, refresh } = props;
  const { dialog } = actions;
  if (dialog === null) return null;
  if (dialog.type !== 'new-folder') return <RowDialog {...commonOf(props)} action={dialog} />;
  const create = (name: string): Promise<unknown> =>
    api.uploadSharedFile(`${joinPath(folder, name)}${KEEP_PATH}`, new Blob([]), {});
  return (
    <NewFolderDialog
      onUnauthorized={onUnauthorized}
      onClose={actions.close}
      onFailed={refresh}
      parent={folder}
      siblingNames={props.siblingNames}
      create={create}
      onDone={() => actions.finish('')}
    />
  );
}
