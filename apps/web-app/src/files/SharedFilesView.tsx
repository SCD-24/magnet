import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Agent } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import type { StreamFactory } from '../stream';
import { Breadcrumbs } from './Breadcrumbs';
import { FilesTable } from './FilesTable';
import { breadcrumbs, listFolder } from './folders';
import { UploadButton } from './UploadButton';
import { UploadList } from './UploadList';
import { useDownload } from './useDownload';
import { useDropZone } from './useDropZone';
import { useFolderFocus } from './useFolderFocus';
import { useSharedFiles } from './useSharedFiles';
import { useUploads } from './useUploads';

const EMPTY_TEXT = 'Files your agents share show up here';

/** Props of SharedFilesView. */
export interface SharedFilesViewProps {
  api: SharedFilesApi;
  agents: readonly Agent[];
  stream: StreamFactory;
  onUnauthorized: () => void;
  /** Leaves the view; shown as a back button when given. */
  onBack?: () => void;
}

function EmptyState({ onFiles }: { onFiles: (files: File[]) => void }) {
  return (
    <div className="files-empty">
      <p>{EMPTY_TEXT}</p>
      <UploadButton primary onFiles={onFiles} />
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

/** Everything the view shows: the list, uploads, the folder and downloads. */
function useFilesModel(props: SharedFilesViewProps) {
  const { api, stream, onUnauthorized } = props;
  const state = useSharedFiles({ api, stream, onUnauthorized });
  const uploads = useUploads(api, state.refresh, onUnauthorized);
  const download = useDownload(api, onUnauthorized);
  const [folder, setFolder] = useState('');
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
  return { state, uploads, download, folder, entries, versions, upload, open };
}

/** The upload button beside the title; the empty state has its own. */
function HeaderUpload({ model }: { model: ReturnType<typeof useFilesModel> }) {
  if (model.state.phase !== 'ready' || model.entries.length === 0) return null;
  return <UploadButton primary={false} onFiles={model.upload} />;
}

interface ContentProps {
  model: ReturnType<typeof useFilesModel>;
  agents: readonly Agent[];
  folderName: string;
}

/** What sits under the title: loading, error, empty state or the table, then the uploads. */
function Content({ model, agents, folderName }: ContentProps) {
  const { state, uploads, download, entries, versions, upload, open } = model;
  const ready = state.phase === 'ready';
  return (
    <>
      {state.phase === 'loading' && <p role="status">Loading shared files…</p>}
      {state.phase === 'error' && <LoadError message={state.error} onRetry={state.retry} />}
      {download.error && <p role="alert">{download.error}</p>}
      {ready && entries.length === 0 && <EmptyState onFiles={upload} />}
      {ready && entries.length > 0 && (
        <FilesTable
          entries={entries}
          agents={agents}
          folderName={folderName}
          onOpenFolder={open}
          onDownload={download.start}
        />
      )}
      <UploadList uploads={uploads} versions={versions} />
    </>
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
      <Breadcrumbs ref={current} crumbs={crumbs} onOpen={model.open} />
      <Content
        model={model}
        agents={props.agents}
        folderName={crumbs[crumbs.length - 1]?.name ?? ''}
      />
      {drop.dragging && <p className="files-drop-hint">Drop files to upload</p>}
    </section>
  );
}
