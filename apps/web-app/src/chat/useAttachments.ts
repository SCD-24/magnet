import {
  useEffect,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { SharedFile } from '@magnet/api-contract';
import { isUnauthorized } from '../api';
import { useDropZone, type DropZone } from '../files/useDropZone';
import type { AttachmentRef } from '../messageInput';
import type { SharedFilesApi } from '../sharedFilesApi';
import {
  hasPreview,
  MAX_FILES,
  namePasted,
  PASTE_MEDIA_TYPE,
  screenFiles,
  uploadFailureText,
} from './attachmentLimits';
import { FILES_NOT_READY_TEXT, type FilesBlock } from './filesBlock';
import { useSharedImageAccess } from './sharedImageContext';
import { needsShrinking, shrinkImage } from './shrinkImage';

const MAX_CONCURRENT = 3;
const OCTET_STREAM = 'application/octet-stream';
const MAX_REF_TEXT = 255;

type UploadClient = Pick<SharedFilesApi, 'uploadChatAttachment' | 'deleteSharedFile'>;

export interface AttachmentTarget {
  threadId?: string;
  onUnauthorized: () => void;
}

export interface PasteStats {
  text: string;
  characters: number;
  lines: number;
  intoCommand?: boolean;
}

export interface TrayItem {
  id: number;
  name: string;
  type: string;
  size: number;
  loaded: number;
  previewUrl?: string;
  ref?: AttachmentRef;
  paste?: PasteStats;
  shrink?: 'working' | 'done' | 'kept';
}

export interface Tray {
  items: TrayItem[];
  notices: string[];
  uploading: boolean;
  ready: boolean;
  refs: AttachmentRef[];
  add: (files: readonly File[]) => void;
  addPaste: (file: File, stats: PasteStats) => void;
  remove: (id: number) => void;
  clear: () => void;
}

interface Job {
  id: number;
  file: File;
  threadId: string;
  paste?: PasteStats;
}

interface Live {
  next: number;
  active: number;
  queue: Job[];
  held: Set<number>;
  aborts: Map<number, AbortController>;
  removed: Set<number>;
  urls: Map<number, string>;
}

interface Ctx {
  live: Live;
  api: UploadClient;
  onUnauthorized: () => void;
  setItems: Dispatch<SetStateAction<TrayItem[]>>;
  setNotices: Dispatch<SetStateAction<string[]>>;
}

function newLive(): Live {
  return {
    next: 0,
    active: 0,
    queue: [],
    held: new Set(),
    aborts: new Map(),
    removed: new Set(),
    urls: new Map(),
  };
}

function refOf({ file, paste }: Job, row: SharedFile): AttachmentRef {
  const ref: AttachmentRef = {
    path: row.path,
    version: row.version,
    sha256: row.sha256,
    name: (file.name || 'file').slice(0, MAX_REF_TEXT),
    mediaType: (file.type || OCTET_STREAM).slice(0, MAX_REF_TEXT),
    size: row.size,
  };
  return paste ? { ...ref, mediaType: PASTE_MEDIA_TYPE, source: 'paste' } : ref;
}

function discard(api: UploadClient, row: Pick<SharedFile, 'path' | 'version'>): void {
  api.deleteSharedFile(row.path, row.version).catch(() => undefined);
}

function patch(ctx: Ctx, id: number, change: Partial<TrayItem>): void {
  ctx.setItems((items) => items.map((item) => (item.id === id ? { ...item, ...change } : item)));
}

function forget(ctx: Ctx, id: number): void {
  const url = ctx.live.urls.get(id);
  if (url) URL.revokeObjectURL(url);
  ctx.live.urls.delete(id);
  ctx.live.held.delete(id);
  ctx.setItems((items) => items.filter((item) => item.id !== id));
}

function finished(ctx: Ctx, job: Job, row: SharedFile): void {
  if (ctx.live.removed.has(job.id)) {
    discard(ctx.api, row);
    return;
  }
  patch(ctx, job.id, { loaded: job.file.size, ref: refOf(job, row) });
}

function failed(ctx: Ctx, job: Job, error: unknown): void {
  if (ctx.live.removed.has(job.id)) return;
  if (isUnauthorized(error)) ctx.onUnauthorized();
  forget(ctx, job.id);
  const text = `${job.file.name}: ${uploadFailureText(error)}`;
  ctx.setNotices((notices) => [...notices, text]);
}

function upload(ctx: Ctx, job: Job, signal: AbortSignal): Promise<void> {
  const onProgress = (loaded: number): void => patch(ctx, job.id, { loaded });
  return ctx.api.uploadChatAttachment(job.threadId, job.file, { onProgress, signal }).then(
    (row) => finished(ctx, job, row),
    (error: unknown) => failed(ctx, job, error),
  );
}

async function shrinkThenUpload(ctx: Ctx, job: Job, signal: AbortSignal): Promise<void> {
  const file = await shrinkImage(job.file);
  if (signal.aborted) return;
  if (file === job.file) {
    patch(ctx, job.id, { shrink: 'kept' });
    return upload(ctx, job, signal);
  }
  patch(ctx, job.id, { size: file.size, loaded: 0, shrink: 'done' });
  return upload(ctx, { ...job, file }, signal);
}

function run(ctx: Ctx, job: Job): void {
  const { live } = ctx;
  const controller = new AbortController();
  live.active += 1;
  live.aborts.set(job.id, controller);
  const done = needsShrinking(job.file)
    ? shrinkThenUpload(ctx, job, controller.signal)
    : upload(ctx, job, controller.signal);
  void done.finally(() => {
    live.active -= 1;
    live.aborts.delete(job.id);
    pump(ctx);
  });
}

function pump(ctx: Ctx): void {
  const { live } = ctx;
  while (live.active < MAX_CONCURRENT) {
    const job = live.queue.shift();
    if (!job) return;
    run(ctx, job);
  }
}

function enqueue(ctx: Ctx, file: File, threadId: string, paste?: PasteStats): TrayItem {
  const { live } = ctx;
  const id = live.next++;
  const previewUrl = hasPreview(file.type) ? URL.createObjectURL(file) : undefined;
  if (previewUrl) live.urls.set(id, previewUrl);
  live.held.add(id);
  live.queue.push({ id, file, threadId, paste });
  const { name, type, size } = file;
  const shrink = needsShrinking(file) ? { shrink: 'working' as const } : {};
  const extra = { ...(previewUrl ? { previewUrl } : {}), ...(paste ? { paste } : {}), ...shrink };
  return { id, name, type, size, loaded: 0, ...extra };
}

function addFiles(ctx: Ctx, files: readonly File[], threadId: string, paste?: PasteStats): void {
  const room = MAX_FILES - ctx.live.held.size;
  const { accepted, refused } = screenFiles(files, room);
  const added = accepted.map((file) => enqueue(ctx, file, threadId, paste));
  ctx.setNotices(refused);
  ctx.setItems((items) => [...items, ...added]);
  pump(ctx);
}

function removeFile(ctx: Ctx, item: TrayItem): void {
  const { live } = ctx;
  live.removed.add(item.id);
  live.queue = live.queue.filter((job) => job.id !== item.id);
  live.aborts.get(item.id)?.abort();
  if (item.ref) discard(ctx.api, item.ref);
  forget(ctx, item.id);
}

function clearTray(ctx: Ctx, items: readonly TrayItem[]): void {
  items.forEach((item) => forget(ctx, item.id));
  ctx.setNotices([]);
}

function teardown(live: Live): void {
  live.queue = [];
  live.aborts.forEach((controller, id) => {
    live.removed.add(id);
    controller.abort();
  });
  live.urls.forEach((url) => URL.revokeObjectURL(url));
  live.urls.clear();
}

function progressOf(items: readonly TrayItem[]): Pick<Tray, 'refs' | 'uploading'> {
  const refs = items.flatMap((item) => (item.ref ? [item.ref] : []));
  return { refs, uploading: refs.length < items.length };
}

const NO_ACTIONS: Pick<Tray, 'add' | 'addPaste' | 'remove' | 'clear'> = {
  add: () => undefined,
  addPaste: () => undefined,
  remove: () => undefined,
  clear: () => undefined,
};

function actionsOf(ctx: Ctx | undefined, threadId: string | undefined, items: TrayItem[]) {
  if (!ctx) return NO_ACTIONS;
  const add = (files: readonly File[], paste?: PasteStats): void => {
    if (threadId === undefined) ctx.setNotices([FILES_NOT_READY_TEXT]);
    else addFiles(ctx, files, threadId, paste);
  };
  return {
    add: (files: readonly File[]): void => add(files),
    addPaste: (file: File, stats: PasteStats): void => add([file], stats),
    remove: (id: number): void => {
      const item = items.find((candidate) => candidate.id === id);
      if (item) removeFile(ctx, item);
    },
    clear: (): void => clearTray(ctx, items),
  };
}

export function useAttachments(api?: UploadClient, target?: AttachmentTarget): Tray {
  const [items, setItems] = useState<TrayItem[]>([]);
  const [notices, setNotices] = useState<string[]>([]);
  const [live] = useState(newLive);
  useEffect(() => () => teardown(live), [live]);
  const threadId = target?.threadId;
  const ctx: Ctx | undefined =
    api && target
      ? { live, api, onUnauthorized: target.onUnauthorized, setItems, setNotices }
      : undefined;
  const ready = threadId !== undefined;
  return { items, notices, ready, ...progressOf(items), ...actionsOf(ctx, threadId, items) };
}

export interface ComposerTray {
  enabled: boolean;
  tray: Tray;
  dragging: boolean;
  block: FilesBlock;
  dropHandlers?: DropZone['handlers'];
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
}

function refusedDrops(disabled: boolean, drop: DropZone): DropZone['handlers'] | undefined {
  return disabled ? drop.handlers : undefined;
}

function pasteHandler(tray: Tray, block: FilesBlock) {
  return (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = Array.from(event.clipboardData.files);
    if (files.length === 0) return;
    if (!event.clipboardData.types.includes('text/plain')) event.preventDefault();
    if (block.command !== undefined) return block.refuse();
    tray.add(namePasted(files, Date.now()));
  };
}

export function useComposerTray(
  target: AttachmentTarget | undefined,
  disabled: boolean,
  block: FilesBlock,
): ComposerTray {
  const access = useSharedImageAccess();
  const tray = useAttachments(access?.api, target);
  const enabled = access !== undefined && target !== undefined && !disabled;
  const notReady = enabled && !tray.ready;
  const active = block.command !== undefined || disabled || notReady;
  const drop = useDropZone(tray.add, { active, refuse: block.refuse });
  if (!enabled)
    return { enabled, tray, block, dragging: false, dropHandlers: refusedDrops(disabled, drop) };
  const onPaste = pasteHandler(tray, block);
  return {
    enabled,
    tray,
    block,
    dragging: drop.dragging && !notReady,
    dropHandlers: drop.handlers,
    onPaste,
  };
}
