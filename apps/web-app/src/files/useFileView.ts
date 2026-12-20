import { useCallback, useEffect, useRef, useState } from 'react';
import type { SharedFile } from '@magnet/api-contract';
import { isUnauthorized } from '../api';
import type { SharedFilesApi } from '../sharedFilesApi';
import {
  MAX_PREVIEW_BYTES,
  blobType,
  decodeUtf8,
  isTextKind,
  previewKind,
  type PreviewKind,
} from './filePreview';

const LOAD_FAILED = "Couldn't open this file. Try again.";

export interface ReadyView {
  phase: 'ready';
  row: SharedFile;
  kind: PreviewKind;
  contentType: string;
  text?: string;
  url?: string;
}

export type FileView =
  | { phase: 'loading' }
  | { phase: 'missing' }
  | { phase: 'error'; message: string }
  | { phase: 'too-large'; row: SharedFile }
  | ReadyView;

async function toView(path: string, blob: Blob, row: SharedFile): Promise<ReadyView> {
  const contentType = blob.type;
  const kind = previewKind(path, contentType);
  const base = { phase: 'ready', row, contentType } as const;
  if (isTextKind(kind)) {
    const text = decodeUtf8(await blob.arrayBuffer());
    return text === undefined ? { ...base, kind: 'none' } : { ...base, kind, text };
  }
  if (kind === 'none') return { ...base, kind };
  const typed = new Blob([blob], { type: blobType(path, contentType, kind) });
  return { ...base, kind, url: URL.createObjectURL(typed) };
}

function parentFolder(path: string): string | undefined {
  const cut = path.lastIndexOf('/');
  return cut > 0 ? path.slice(0, cut) : undefined;
}

async function currentRow(api: SharedFilesApi, path: string): Promise<SharedFile | undefined> {
  const rows = await api.listAllSharedFiles(parentFolder(path));
  return rows.find((candidate) => candidate.path === path);
}

async function load(api: SharedFilesApi, path: string): Promise<FileView> {
  const row = await currentRow(api, path);
  if (!row) return { phase: 'missing' };
  if (row.size > MAX_PREVIEW_BYTES) return { phase: 'too-large', row };
  const file = await api.downloadSharedFile(path);
  const shown = file.version === undefined ? row : { ...row, version: file.version };
  return toView(path, file.blob, shown);
}

function fetchInto(
  api: SharedFilesApi,
  path: string,
  setView: (view: FileView) => void,
  onUnauthorized: () => void,
): () => void {
  let live = true;
  let url: string | undefined;
  load(api, path).then(
    (next) => {
      if (next.phase === 'ready') url = next.url;
      if (live) setView(next);
      else if (url) URL.revokeObjectURL(url);
    },
    (failure: unknown) => {
      if (!live) return;
      if (isUnauthorized(failure)) onUnauthorized();
      else setView({ phase: 'error', message: LOAD_FAILED });
    },
  );
  return () => {
    live = false;
    if (url) URL.revokeObjectURL(url);
  };
}

export interface FileViewState {
  view: FileView;
  reload: () => void;
  saved: (text: string, row: SharedFile) => void;
}

export function useFileView(
  api: SharedFilesApi,
  path: string,
  onUnauthorized: () => void,
): FileViewState {
  const [view, setView] = useState<FileView>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const signOut = useRef(onUnauthorized);
  signOut.current = onUnauthorized;
  useEffect(() => fetchInto(api, path, setView, () => signOut.current()), [api, path, attempt]);
  const reload = useCallback(() => {
    setView({ phase: 'loading' });
    setAttempt((count) => count + 1);
  }, []);
  const saved = useCallback((text: string, row: SharedFile) => {
    setView((current) => (current.phase === 'ready' ? { ...current, text, row } : current));
  }, []);
  return { view, reload, saved };
}
