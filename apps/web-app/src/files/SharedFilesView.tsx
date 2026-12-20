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
import { BulkBar } from './BulkBar';
import { BulkDeleteDialog } from './DeleteDialogs';
import { FilesTable } from './FilesTable';
import { FileViewer } from './FileViewer';
import { breadcrumbs, listFolder, type FolderNames } from './folders';
import { folderNamesOf } from './folderNames';
import { UploadButton } from './UploadButton';
import { UploadList } from './UploadList';
import { useDownload } from './useDownload';
import { useDropZone } from './useDropZone';
import { useFolderFocus } from './useFolderFocus';
import { useRoomTitles, type RoomLister } from './useRoomTitles';
import { useSharedFiles, type SharedFilesState } from './useSharedFiles';
import { useSelection, useSelectionKeys } from './useSelection';
import { useSharedFileRoute } from './useSharedRoute';
import { useUploads } from './useUploads';

const EMPTY_TEXT = 'Files your agents share show up here';
const EMPTY_HINT = 'Agents can read what you upload. Drop files here, or attach them in a chat.';
const LIST_HINT = 'Agents can read these files. Drop files anywhere here to upload.';

export interface SharedFilesViewProps {
  api: SharedFilesApi;
  agents: readonly Agent[];
  roomsApi?: RoomLister;
  stream: StreamFactory;
  onUnauthorized: () => void;
  onBack?: () => void;
}

function NewFolderButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="button" onClick={onClick}>
      New folder
    </button>
  );
}

interface EmptyProps {
  text: string;
  hint?: string;
  onFiles: (files: File[]) => void;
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

function useViewActions(
  state: SharedFilesState,
  folder: string,
  setFolder: (f: string) => void,
  names: FolderNames,
) {
  const tableRef = useRef<HTMLTableElement>(null);
  const { files, refresh } = state;
  const actions = useFileActions({ files, refresh, folder, setFolder, tableRef, names });
  return { actions, tableRef };
}

function useRows(files: readonly SharedFile[], folder: string, props: SharedFilesViewProps) {
  const { agents, roomsApi: api, onUnauthorized } = props;
  const rooms = useRoomTitles({ api, files, onUnauthorized });
  const names = useMemo(() => folderNamesOf(agents, rooms), [agents, rooms]);
  const entries = useMemo(() => listFolder(files, folder, names), [files, folder, names]);
  return { names, entries };
}

function useFilesModel(props: SharedFilesViewProps) {
  const { api, stream, onUnauthorized } = props;
  const state = useSharedFiles({ api, stream, onUnauthorized });
  const uploads = useUploads(api, state.refresh, onUnauthorized);
  const download = useDownload(api, onUnauthorized);
  const [folder, setFolder] = useState('');
  const { names, entries } = useRows(state.files, folder, props);
  const { actions, tableRef } = useViewActions(state, folder, setFolder, names);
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
  const selection = useSelection(entries, folder);
  return {
    ...{ state, uploads, download, folder, entries, versions, upload, open, actions, tableRef },
    ...{ route, selection, names },
  };
}

function useFileFolder(files: readonly SharedFile[], setFolder: (folder: string) => void) {
  const route = useSharedFileRoute();
  const { file } = route;
  useEffect(() => {
    if (file !== undefined) setFolder(file.slice(0, Math.max(file.lastIndexOf('/'), 0)));
  }, [file, files, setFolder]);
  return route;
}

type FilesModel = ReturnType<typeof useFilesModel>;

function hasList(model: ReturnType<typeof useFilesModel>): boolean {
  return model.state.phase === 'ready' && model.entries.length > 0;
}

function HeaderUpload({ model }: { model: ReturnType<typeof useFilesModel> }) {
  if (!hasList(model)) return null;
  return (
    <>
      <UploadButton primary onFiles={model.upload} />
      {canCreateFolderIn(model.folder) && <NewFolderButton onClick={model.actions.openNewFolder} />}
    </>
  );
}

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

function Table({ model, agents, folderName }: ContentProps) {
  const { selection, actions } = model;
  return (
    <>
      <BulkBar
        count={selection.entries.length}
        onDelete={() => actions.openBulk(selection.entries)}
        onClear={selection.clear}
      />
      <FilesTable
        entries={model.entries}
        agents={agents}
        folderName={folderName}
        onOpenFolder={model.open}
        onOpenFile={model.route.openFile}
        onDownload={model.download.start}
        onAction={actions.onAction}
        tableRef={model.tableRef}
        selection={selection}
      />
    </>
  );
}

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

interface DialogProps {
  model: ReturnType<typeof useFilesModel>;
  api: SharedFilesApi;
  onUnauthorized: () => void;
}

function BulkDialog({ model, api, onUnauthorized }: DialogProps) {
  const { actions } = model;
  if (actions.bulk === null) return null;
  return (
    <BulkDeleteDialog
      api={api}
      files={model.state.files}
      folder={model.folder}
      entries={actions.bulk}
      onUnauthorized={onUnauthorized}
      onClose={actions.closeBulk}
      onFailed={actions.bulkFailed}
      onDone={actions.bulkDeleted}
    />
  );
}

function ViewDialogs(p: DialogProps) {
  const { model, api, onUnauthorized } = p;
  return (
    <>
      <BulkDialog {...p} />
      <FileDialogs
        actions={model.actions}
        api={api}
        files={model.state.files}
        folder={model.folder}
        siblingNames={model.entries.map((entry) => entry.name)}
        names={model.names}
        onUnauthorized={onUnauthorized}
        refresh={model.state.refresh}
      />
    </>
  );
}

function ListHeader({ model, onBack }: { model: FilesModel; onBack?: () => void }) {
  return (
    <>
      <Header onBack={onBack}>
        <HeaderUpload model={model} />
      </Header>
      {hasList(model) && <p className="files-hint">{LIST_HINT}</p>}
    </>
  );
}

function useListRoot(model: FilesModel) {
  const root = useRef<HTMLElement>(null);
  useSelectionKeys(root, model.selection, model.route.file === undefined);
  return root;
}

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

export function SharedFilesView(props: SharedFilesViewProps) {
  const model = useFilesModel(props);
  const crumbs = useMemo(() => breadcrumbs(model.folder, model.names), [model.folder, model.names]);
  const current = useFolderFocus(model.folder);
  const drop = useDropZone(model.upload);
  const { file } = model.route;
  const root = useListRoot(model);
  if (file !== undefined) return <OpenFile key={file} file={file} view={props} model={model} />;
  return (
    <section
      ref={root}
      className={drop.dragging ? 'files-view files-dragging' : 'files-view'}
      aria-label="Shared files"
      data-testid="shared-files"
      {...drop.handlers}
    >
      <ListHeader model={model} onBack={props.onBack} />
      <Breadcrumbs ref={current} crumbs={crumbs} onOpen={model.open} />
      <Content model={model} agents={props.agents} folderName={crumbs.at(-1)?.name ?? ''} />
      <ViewDialogs model={model} api={props.api} onUnauthorized={props.onUnauthorized} />
      {drop.dragging && <p className="files-drop-hint">Drop files to upload</p>}
    </section>
  );
}
