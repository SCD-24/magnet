import type { SharedFile } from '@magnet/api-contract';
import type { Agent } from '../api';
import { AgentAvatar } from '../chat/AgentAvatar';
import { formatHandle } from '../chat/handle';
import { FileIcon, FolderIcon } from './icons';
import { AGENTS_FOLDER, AGENTS_FOLDER_LABEL, formatSize, formatWhen, type Entry } from './folders';

const UNKNOWN_AGENT = { id: 'unknown', handle: 'agent' };

function ChangedBy({ file, agents }: { file: SharedFile; agents: readonly Agent[] }) {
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
  onDownload: (path: string, name: string) => void;
}

function entryFile(entry: Entry): SharedFile {
  return entry.kind === 'folder' ? entry.latest : entry.file;
}

function sizeText(entry: Entry): string {
  if (entry.kind === 'file') return formatSize(entry.file.size);
  return entry.count === 1 ? '1 file' : `${String(entry.count)} files`;
}

function EntryName({ entry, onOpenFolder }: Pick<RowProps, 'entry' | 'onOpenFolder'>) {
  if (entry.kind === 'file') {
    return (
      <span className="files-file">
        <FileIcon />
        <span className="files-file-name">{entry.name}</span>
      </span>
    );
  }
  return (
    <button
      type="button"
      className={entry.path === AGENTS_FOLDER ? 'files-folder files-folder-agents' : 'files-folder'}
      onClick={() => onOpenFolder(entry.path)}
    >
      <FolderIcon />
      <span>{entry.path === AGENTS_FOLDER ? AGENTS_FOLDER_LABEL : entry.name}</span>
      <span className="visually-hidden"> (folder)</span>
    </button>
  );
}

function Actions({ entry, onDownload }: Pick<RowProps, 'entry' | 'onDownload'>) {
  if (entry.kind !== 'file') return null;
  return (
    <button
      type="button"
      className="button button-sm"
      onClick={() => onDownload(entry.path, entry.name)}
    >
      Download<span className="visually-hidden"> {entry.name}</span>
    </button>
  );
}

function Row({ entry, agents, onOpenFolder, onDownload }: RowProps) {
  const file = entryFile(entry);
  const when = formatWhen(file.updated_at);
  return (
    <tr>
      <th scope="row" className="files-name">
        <EntryName entry={entry} onOpenFolder={onOpenFolder} />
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
      <td className="files-actions">
        <Actions entry={entry} onDownload={onDownload} />
      </td>
    </tr>
  );
}

const COLUMNS: readonly [string, string][] = [
  ['files-name', 'Name'],
  ['files-size', 'Size'],
  ['files-when', 'Last changed'],
  ['files-by', 'Changed by'],
];

function HeaderRow() {
  return (
    <tr>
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
  onDownload: (path: string, name: string) => void;
}

/**
 * The files of one folder as a table: name, size, last changed and who changed it. Under 720px
 * the size and date move below the name and the agent stays in its own column.
 * @param props - rows, agents and callbacks.
 * @returns the table.
 */
export function FilesTable({ entries, agents, folderName, ...handlers }: FilesTableProps) {
  return (
    <table className="files-table">
      <caption className="visually-hidden">Files in {folderName}</caption>
      <thead>
        <HeaderRow />
      </thead>
      <tbody>
        {entries.map((entry) => (
          <Row key={`${entry.kind}:${entry.path}`} entry={entry} agents={agents} {...handlers} />
        ))}
      </tbody>
    </table>
  );
}
