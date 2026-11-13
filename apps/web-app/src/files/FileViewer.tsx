import { useEffect, useRef } from 'react';
import type { SharedFile } from '@magnet/api-contract';
import type { Agent } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import { previewKind, readOnlyReason } from './filePreview';
import { FilePreview, NoPreview } from './FilePreview';
import { DiscardDialog, FileEditor } from './FileEditor';
import { ChangedBy } from './FilesTable';
import { formatSize, formatWhen } from './folders';
import { useDownload } from './useDownload';
import { useFileEditor, type FileEditorState } from './useFileEditor';
import { useFileView, type FileView, type FileViewState } from './useFileView';

const MISSING = 'This file no longer exists.';

/** Props of FileViewer. */
export interface FileViewerProps {
  api: SharedFilesApi;
  path: string;
  /** Agents, for "changed by". */
  agents: readonly Agent[];
  /** Back to the list. */
  onBack: () => void;
  onUnauthorized: () => void;
  /** Called after a save, so the list can refresh. */
  onSaved: () => void;
}

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function rowOf(view: FileView): SharedFile | undefined {
  return view.phase === 'ready' || view.phase === 'too-large' ? view.row : undefined;
}

/** Size, last change and who made it. */
function Facts({ row, agents }: { row: SharedFile; agents: readonly Agent[] }) {
  return (
    <dl className="file-view-facts">
      <dt className="visually-hidden">Size</dt>
      <dd>{formatSize(row.size)}</dd>
      <dt className="visually-hidden">Last changed</dt>
      <dd>
        <time dateTime={row.updated_at}>{formatWhen(row.updated_at)}</time>
      </dd>
      <dt className="visually-hidden">Changed by</dt>
      <dd>
        <ChangedBy file={row} agents={agents} />
      </dd>
    </dl>
  );
}

/** Edit, or the reason the file is read-only, in its place. */
function EditControl({ view, editor }: { view: FileView; editor: FileEditorState }) {
  if (view.phase !== 'ready' && view.phase !== 'too-large') return null;
  if (editor.editing) return null;
  const kind = view.phase === 'ready' ? view.kind : previewKind(view.row.path, '');
  const reason = readOnlyReason(view.row.path, view.row.size, kind);
  if (reason) return <p className="file-view-readonly">{reason}</p>;
  return (
    <button type="button" className="button button-primary" onClick={editor.start}>
      Edit
    </button>
  );
}

interface ModelProps {
  input: FileViewerProps;
  file: FileViewState;
  editor: FileEditorState;
  download: () => void;
  downloadError?: string;
}

/** Title row: Back to files, the name, Download and Edit. */
function ViewerHeader({ input, file, editor, download }: ModelProps) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <header className="files-header file-view-header">
      <button type="button" className="button button-sm" onClick={editor.back}>
        Back to files
      </button>
      <h1 ref={title} tabIndex={-1} className="files-title file-view-title">
        {nameOf(input.path)}
      </h1>
      <div className="file-view-actions">
        <button type="button" className="button" onClick={download}>
          Download
        </button>
        <EditControl view={file.view} editor={editor} />
      </div>
    </header>
  );
}

/** The editor, or the preview of the loaded file. */
function Body({ input, file, editor, download }: ModelProps) {
  const { view } = file;
  const name = nameOf(input.path);
  const reload = (): void => {
    editor.stop();
    file.reload();
  };
  if (view.phase === 'loading') return <p role="status">Loading {name}…</p>;
  if (view.phase === 'missing') return <p role="alert">{MISSING}</p>;
  if (view.phase === 'error') return <p role="alert">{view.message}</p>;
  if (view.phase === 'too-large') return <NoPreview tooLarge name={name} onDownload={download} />;
  if (editor.editing) return <FileEditor name={name} editor={editor} onReload={reload} />;
  return <FilePreview view={view} name={name} onDownload={download} />;
}

/** The loaded file, its edit state and the download action. */
function useViewer(props: FileViewerProps): ModelProps {
  const { api, path, onUnauthorized, onSaved } = props;
  const file = useFileView(api, path, onUnauthorized);
  const saved = (text: string, row: SharedFile): void => {
    file.saved(text, row);
    onSaved();
  };
  const view = file.view.phase === 'ready' ? file.view : undefined;
  const { onBack } = props;
  const editor = useFileEditor({ api, path, view, onSaved: saved, onUnauthorized, onBack });
  const downloader = useDownload(api, onUnauthorized);
  const download = (): void => downloader.start(path);
  return { input: props, file, editor, download, downloadError: downloader.error };
}

/**
 * One shared file on its own page: a header with Back to files, the name, size, last change, who
 * made it and Download, then the preview by type; text files can be edited and saved.
 * @param props - client, path, agents and callbacks.
 * @returns the page.
 */
export function FileViewer(props: FileViewerProps) {
  const model = useViewer(props);
  const { file, editor } = model;
  const row = rowOf(file.view);
  return (
    <section className="files-view file-view" aria-label={nameOf(props.path)}>
      <ViewerHeader {...model} />
      {row && <Facts row={row} agents={props.agents} />}
      {model.downloadError && <p role="alert">{model.downloadError}</p>}
      <Body {...model} />
      <p role="status" className="files-status">
        {editor.status}
      </p>
      {editor.confirm && <DiscardDialog onDiscard={editor.discard} onKeep={editor.keepEditing} />}
    </section>
  );
}
