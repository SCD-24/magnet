import type { Ref } from 'react';
import type { SharedFile } from '@magnet/api-contract';
import type { Agent } from '../api';
import { AgentAvatar } from '../chat/AgentAvatar';
import { formatHandle } from '../chat/handle';
import { FileIcon, FolderIcon } from './icons';
import type { RowAction } from './actions';
import {
  AGENTS_FOLDER,
  entryLabel,
  formatSize,
  formatWhen,
  isProtectedRoot,
  type Entry,
} from './folders';
import { RowMenu, type RowMenuItem } from './RowMenu';
import { SelectBox } from './SelectBox';
import { entryKey, isSelectable } from './selection';
import type { Selection } from './useSelection';

const UNKNOWN_AGENT = { id: 'unknown', handle: 'agent' };

/** Who last changed a file: You, or the agent's avatar and handle. */
export function ChangedBy({ file, agents }: { file: SharedFile; agents: readonly Agent[] }) {
  const actor = file.last_actor;
  if (actor.kind === 'user') return <span className="files-user">You</span>;
  const agent = agents.find((candidate) => candidate.id === actor.id);
  return (
    <span className="files-agent">
      <AgentAvatar agent={agent ?? UNKNOWN_AGENT} />
      <span className="files-agent-handle">
        {agent ? formatHandle(agent.handle) : 'Unknown agent'}
      </span>
    </span>
  );
}

interface RowProps {
  entry: Entry;
  agents: readonly Agent[];
  onOpenFolder: (path: string) => void;
  onOpenFile: (path: string) => void;
  onDownload: (path: string, name: string) => void;
  onAction: (action: RowAction) => void;
}

function entryFile(entry: Entry): SharedFile {
  return entry.kind === 'folder' ? entry.latest : entry.file;
}

function sizeText(entry: Entry): string {
  if (entry.kind === 'file') return formatSize(entry.file.size);
  return entry.count === 1 ? '1 file' : `${String(entry.count)} files`;
}

function EntryName({
  entry,
  onOpenFolder,
  onOpenFile,
}: Pick<RowProps, 'entry' | 'onOpenFolder' | 'onOpenFile'>) {
  if (entry.kind === 'file') {
    return (
      <button type="button" className="files-file" onClick={() => onOpenFile(entry.path)}>
        <FileIcon />
        <span className="files-file-name">{entry.name}</span>
      </button>
    );
  }
  return (
    <button
      type="button"
      className={entry.path === AGENTS_FOLDER ? 'files-folder files-folder-agents' : 'files-folder'}
      onClick={() => onOpenFolder(entry.path)}
    >
      <FolderIcon />
      <span>{entryLabel(entry)}</span>
      <span className="visually-hidden"> (folder)</span>
    </button>
  );
}

const FILE_ITEMS: RowMenuItem[] = [
  { key: 'open', label: 'Open' },
  { key: 'download', label: 'Download' },
  { key: 'move-file', label: 'Move' },
  { key: 'delete-file', label: 'Delete' },
];
const FOLDER_ITEMS: RowMenuItem[] = [{ key: 'delete-folder', label: 'Delete' }];

type ActionProps = Omit<RowProps, 'agents' | 'onOpenFolder'>;

/** Runs the menu item `key` chosen on the row of `entry`. */
function runAction(key: string, props: ActionProps): void {
  const { entry, onDownload, onAction } = props;
  if (entry.kind === 'folder') onAction({ type: 'delete-folder', entry });
  else if (key === 'open') props.onOpenFile(entry.path);
  else if (key === 'download') onDownload(entry.path, entry.name);
  else onAction({ type: key as 'move-file' | 'delete-file', entry });
}

/** Every row action in one More actions menu; app-owned folders have no menu. */
function Actions(props: ActionProps) {
  const { entry } = props;
  if (entry.kind === 'folder' && isProtectedRoot(entry.path)) return null;
  return (
    <RowMenu
      label={entryLabel(entry)}
      rowKey={entry.path}
      items={entry.kind === 'file' ? FILE_ITEMS : FOLDER_ITEMS}
      onChoose={(key) => runAction(key, props)}
    />
  );
}

function ActionsCell(props: ActionProps) {
  return (
    <td className="files-actions">
      <Actions {...props} />
    </td>
  );
}

/** The row's checkbox cell; empty for the app-owned folders, which cannot be selected. */
function SelectCell({ entry, selection }: { entry: Entry; selection: Selection }) {
  const key = entryKey(entry);
  return (
    <td className="files-select">
      {isSelectable(entry) && (
        <SelectBox
          label={`Select ${entryLabel(entry)}`}
          state={selection.selected.has(key) ? 'true' : 'false'}
          onToggle={(shift) => selection.toggle(key, shift)}
        />
      )}
    </td>
  );
}

function Row({ entry, agents, onOpenFolder, selection, ...handlers }: RowProps & SelectProps) {
  const file = entryFile(entry);
  const when = formatWhen(file.updated_at);
  const selected = selection.selected.has(entryKey(entry));
  return (
    <tr className={selected ? 'files-row-selected' : undefined}>
      <SelectCell entry={entry} selection={selection} />
      <th scope="row" className="files-name">
        <EntryName entry={entry} onOpenFolder={onOpenFolder} onOpenFile={handlers.onOpenFile} />
        <span className="files-meta">
          {sizeText(entry)} · {when}
        </span>
      </th>
      <td className="files-size">{sizeText(entry)}</td>
      <td className="files-when">
        <time dateTime={file.updated_at}>{when}</time>
      </td>
      <td className="files-by">
        <ChangedBy file={file} agents={agents} />
      </td>
      <ActionsCell entry={entry} {...handlers} />
    </tr>
  );
}

const COLUMNS: readonly [string, string][] = [
  ['files-name', 'Name'],
  ['files-size', 'Size'],
  ['files-when', 'Last changed'],
  ['files-by', 'Changed by'],
];

/** The selection of the table's folder. */
interface SelectProps {
  selection: Selection;
}

/** Header row; its checkbox selects every selectable row of the folder. */
function HeaderRow({ selection, folderName }: SelectProps & { folderName: string }) {
  return (
    <tr>
      <th scope="col" className="files-select">
        {selection.available && (
          <SelectBox
            label={`Select all in ${folderName}`}
            state={selection.all}
            onToggle={selection.toggleAll}
          />
        )}
      </th>
      {COLUMNS.map(([className, label]) => (
        <th key={className} scope="col" className={className}>
          {label}
        </th>
      ))}
      <th scope="col" className="files-actions">
        <span className="visually-hidden">Actions</span>
      </th>
    </tr>
  );
}

/** Props of FilesTable. */
export interface FilesTableProps {
  entries: readonly Entry[];
  agents: readonly Agent[];
  /** Name of the folder shown, for the table's accessible name. */
  folderName: string;
  onOpenFolder: (path: string) => void;
  /** Opens a file in the viewer. */
  onOpenFile: (path: string) => void;
  onDownload: (path: string, name: string) => void;
  onAction: (action: RowAction) => void;
  /** Focus fallback when the row that had focus is gone. */
  tableRef?: Ref<HTMLTableElement>;
  /** The rows picked for a bulk action. */
  selection: Selection;
}

/**
 * The files of one folder as a table: a select checkbox, name, size, last changed and who changed
 * it. Under 720px the size and date move below the name and the agent stays in its own column.
 * @param props - rows, agents, selection and callbacks.
 * @returns the table.
 */
export function FilesTable({
  entries,
  agents,
  folderName,
  tableRef,
  selection,
  ...handlers
}: FilesTableProps) {
  return (
    <table className="files-table" ref={tableRef} tabIndex={-1}>
      <caption className="visually-hidden">Files in {folderName}</caption>
      <thead>
        <HeaderRow selection={selection} folderName={folderName} />
      </thead>
      <tbody>
        {entries.map((entry) => (
          <Row key={entryKey(entry)} {...{ entry, agents, selection }} {...handlers} />
        ))}
      </tbody>
    </table>
  );
}
