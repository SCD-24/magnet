import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SharedFile } from '@magnet/api-contract';
import { FileDialogs } from './FileDialogs';
import { canCreateFolderIn } from './folderRules';
import { EMPTY_FOLDER } from './manageText';
import { useFileActions } from './useFileActions';
import type { Agent } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import type { StreamFactory } from '../stream';
import { Breadcrumbs } from './Breadcrumbs';
import { FilesTable } from './FilesTable';
import { FileViewer } from './FileViewer';
import { breadcrumbs, listFolder } from './folders';
import { UploadButton } from './UploadButton';
import { UploadList } from './UploadList';
import { useDownload } from './useDownload';
import { useDropZone } from './useDropZone';
import { useFolderFocus } from './useFolderFocus';
import { useSharedFiles, type SharedFilesState } from './useSharedFiles';
import { useSharedFileRoute } from './useSharedRoute';
import { useUploads } from './useUploads';

const EMPTY_TEXT = 'Files your agents share show up here';
/** Under the root's empty text: what an upload is for and the other ways in. */
const EMPTY_HINT = 'Agents can read what you upload. Drop files here, or attach them in a chat.';
/** Under the title once there are files: who can read them and the drop path. */
const LIST_HINT = 'Agents can read these files. Drop files anywhere here to upload.';

/** Props of SharedFilesView. */
export interface SharedFilesViewProps {
  api: SharedFilesApi;
  agents: readonly Agent[];
  stream: StreamFactory;
  onUnauthorized: () => void;
  /** Leaves the view; shown as a back button when given. */
  onBack?: () => void;
}

/** The button that opens the New folder dialog. */
function NewFolderButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="button" onClick={onClick}>
      New folder
    </button>
  );
}

interface EmptyProps {
  text: string;
  /** A second, quieter line; the root has one. */
  hint?: string;
  onFiles: (files: File[]) => void;
  /** Opens New folder; omitted where folders cannot be created. */
  onNewFolder?: () => void;
}

function EmptyState({ text, hint, onFiles, onNewFolder }: EmptyProps) {
  return (
    <div className="files-empty">
      <p>{text}</p>
      {hint && <p className="files-hint">{hint}</p>}
      <div className="files-empty-actions">
        <UploadButton primary onFiles={onFiles} />
        {onNewFolder && <NewFolderButton onClick={onNewFolder} />}
      </div>
    </div>
  );
}

interface HeaderProps {
  onBack?: () => void;
  children: ReactNode;
}

/** Title row; the title takes focus when the view opens. */
function Header({ onBack, children }: HeaderProps) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <header className="files-header">
      {onBack && (
        <button type="button" className="button button-sm" onClick={onBack}>
          Back to chat
        </button>
      )}
      <h1 ref={title} tabIndex={-1} className="files-title">
        Shared files
      </h1>
      {children}
    </header>
  );
}

function LoadError({ message, onRetry }: { message?: string; onRetry: () => void }) {
  return (
    <div className="files-error" role="alert">
      <p>{message}</p>
      <button type="button" className="button" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

/** Row and folder actions plus the table ref they return focus to. */
function useViewActions(state: SharedFilesState, folder: string, setFolder: (f: string) => void) {
  const tableRef = useRef<HTMLTableElement>(null);
  const { files, refresh } = state;
  const actions = useFileActions({ files, refresh, folder, setFolder, tableRef });
  return { actions, tableRef };
}

/** Everything the view shows: the list, uploads, the folder and downloads. */
function useFilesModel(props: SharedFilesViewProps) {
  const { api, stream, onUnauthorized } = props;
  const state = useSharedFiles({ api, stream, onUnauthorized });
  const uploads = useUploads(api, state.refresh, onUnauthorized);
  const download = useDownload(api, onUnauthorized);
  const [folder, setFolder] = useState('');
  const { actions, tableRef } = useViewActions(state, folder, setFolder);
  const entries = useMemo(() => listFolder(state.files, folder), [state.files, folder]);
  const versions = useMemo(
    () => new Map(state.files.map((file) => [file.path, file.version])),
    [state.files],
  );
  const upload = useCallback((files: File[]) => uploads.start(files, folder), [uploads, folder]);
  const open = (path: string): void => {
    download.clear();
    setFolder(path);
  };
  const route = useFileFolder(state.files, setFolder);
  return {
    ...{ state, uploads, download, folder, entries, versions, upload, open, actions, tableRef },
    route,
  };
}

/**
 * The open file; the list behind it shows the file's folder, so Back lands there. Set again when
 * the list loads, since an unknown folder falls back to the root.
 */
function useFileFolder(files: readonly SharedFile[], setFolder: (folder: string) => void) {
  const route = useSharedFileRoute();
  const { file } = route;
  useEffect(() => {
    if (file !== undefined) setFolder(file.slice(0, Math.max(file.lastIndexOf('/'), 0)));
  }, [file, files, setFolder]);
  return route;
}

/** Whether the list shows (so the header carries the upload button and the hint). */
function hasList(model: ReturnType<typeof useFilesModel>): boolean {
  return model.state.phase === 'ready' && model.entries.length > 0;
}

/** The upload and New folder buttons beside the title; the empty state has its own. */
function HeaderUpload({ model }: { model: ReturnType<typeof useFilesModel> }) {
  if (!hasList(model)) return null;
  return (
    <>
      <UploadButton primary onFiles={model.upload} />
      {canCreateFolderIn(model.folder) && <NewFolderButton onClick={model.actions.openNewFolder} />}
    </>
  );
}

/** The empty state: the root's own text, or the empty-folder line inside a folder. */
function EmptyView({ model }: { model: ReturnType<typeof useFilesModel> }) {
  const canCreate = canCreateFolderIn(model.folder);
  return (
    <EmptyState
      text={model.folder === '' ? EMPTY_TEXT : EMPTY_FOLDER}
      hint={model.folder === '' ? EMPTY_HINT : undefined}
      onFiles={model.upload}
      onNewFolder={canCreate ? model.actions.openNewFolder : undefined}
    />
  );
}

interface ContentProps {
  model: ReturnType<typeof useFilesModel>;
  agents: readonly Agent[];
  folderName: string;
}

/** Loading, load error and download error lines. */
function Notices({ model }: { model: ReturnType<typeof useFilesModel> }) {
  const { state, download } = model;
  return (
    <>
      {state.phase === 'loading' && <p role="status">Loading shared files…</p>}
      {state.phase === 'error' && <LoadError message={state.error} onRetry={state.retry} />}
      {download.error && <p role="alert">{download.error}</p>}
    </>
  );
}

/** The table of the folder's rows. */
function Table({ model, agents, folderName }: ContentProps) {
  return (
    <FilesTable
      entries={model.entries}
      agents={agents}
      folderName={folderName}
      onOpenFolder={model.open}
      onOpenFile={model.route.openFile}
      onDownload={model.download.start}
      onAction={model.actions.onAction}
      tableRef={model.tableRef}
    />
  );
}

/** What sits under the title: loading, error, empty state or the table, then the uploads. */
function Content({ model, agents, folderName }: ContentProps) {
  const { uploads, versions, entries } = model;
  const ready = model.state.phase === 'ready';
  return (
    <>
      <Notices model={model} />
      {ready && entries.length === 0 && <EmptyView model={model} />}
      {ready && entries.length > 0 && (
        <Table model={model} agents={agents} folderName={folderName} />
      )}
      <p role="status" className="files-status">
        {model.actions.status}
      </p>
      <UploadList uploads={uploads} versions={versions} />
    </>
  );
}

/** The open file or folder dialog, wired to the view's model. */
function ViewDialogs(p: {
  model: ReturnType<typeof useFilesModel>;
  api: SharedFilesApi;
  onUnauthorized: () => void;
}) {
  const { model, api, onUnauthorized } = p;
  return (
    <FileDialogs
      actions={model.actions}
      api={api}
      files={model.state.files}
      folder={model.folder}
      siblingNames={model.entries.map((entry) => entry.name)}
      onUnauthorized={onUnauthorized}
      refresh={model.state.refresh}
    />
  );
}

/** The open file's page, in place of the list. */
function OpenFile(p: {
  file: string;
  view: SharedFilesViewProps;
  model: ReturnType<typeof useFilesModel>;
}) {
  const { file, view, model } = p;
  return (
    <FileViewer
      api={view.api}
      path={file}
      agents={view.agents}
      onBack={model.route.closeFile}
      onUnauthorized={view.onUnauthorized}
      onSaved={model.state.refresh}
    />
  );
}

/**
 * The Shared files view: every file the user and their agents share, browsed folder by folder.
 * Reloads when a `shared_file.*` event arrives; files are uploaded by button or drag and drop.
 * @param props - client, agents for the "changed by" column, stream and callbacks.
 * @returns the view.
 */
export function SharedFilesView(props: SharedFilesViewProps) {
  const model = useFilesModel(props);
  const crumbs = useMemo(() => breadcrumbs(model.folder), [model.folder]);
  const current = useFolderFocus(model.folder);
  const drop = useDropZone(model.upload);
  const { file } = model.route;
  if (file !== undefined) return <OpenFile key={file} file={file} view={props} model={model} />;
  return (
    <section
      className={drop.dragging ? 'files-view files-dragging' : 'files-view'}
      aria-label="Shared files"
      data-testid="shared-files"
      {...drop.handlers}
    >
      <Header onBack={props.onBack}>
        <HeaderUpload model={model} />
      </Header>
      {hasList(model) && <p className="files-hint">{LIST_HINT}</p>}
      <Breadcrumbs ref={current} crumbs={crumbs} onOpen={model.open} />
      <Content model={model} agents={props.agents} folderName={crumbs.at(-1)?.name ?? ''} />
      <ViewDialogs model={model} api={props.api} onUnauthorized={props.onUnauthorized} />
      {drop.dragging && <p className="files-drop-hint">Drop files to upload</p>}
    </section>
  );
}
