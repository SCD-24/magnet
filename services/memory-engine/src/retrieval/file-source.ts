import type { Readable } from 'node:stream';
import { withUserContext } from '@magnet/db';
import type { SharedFilesStore } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { DEFAULT_FILE_TEXT_LIMITS, fileText, kindOf, ownsKey } from './file-text.js';
import type { FileKind } from './file-text.js';
import { pdfText } from './pdf-text.js';
import { loadSource } from './sources.js';
import type { ChunkScope, Db, LoadedSource, SourceDocument, SourceLoader } from './sources.js';

export const FILE_ROWS: readonly [source: string, id: string, from: string] = [
  'file',
  'id',
  'computer.shared_file s WHERE s.user_id = $1::text',
];
export const PREPARE_CONCURRENCY = 4;

export interface FileScope {
  scope: ChunkScope;
  agentId: string | null;
  threadId: string | null;
  taint: string[];
}

export interface PreparedFile {
  sha256: string;
  path: string;
  doc: SourceDocument;
}

export type Prepared = PreparedFile | 'gone' | 'retry';

export interface FileExtractors {
  text?: typeof fileText;
  pdf?: typeof pdfText;
}

export interface PrepareDeps {
  logger?: Pick<Logger, 'warn'>;
  extract?: FileExtractors;
}

interface FileRow {
  id: string;
  path: string;
  object_key: string;
  size_bytes: number;
  content_type: string;
  sha256: string;
  updated_at: Date;
}

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const WEB_TAINT = 'web';
const LOCK_TIMEOUT_SQL = "SET LOCAL lock_timeout = '500ms'";
const ROWS_SQL = `SELECT id, path, object_key, size_bytes, content_type, sha256, updated_at
  FROM computer.shared_file
  WHERE id = ANY($1::text[]) AND user_id = current_setting('app.user_id', true)`;
const CURRENT_SQL = `SELECT sha256, path FROM computer.shared_file
  WHERE id = $1::text AND user_id = current_setting('app.user_id', true)`;
const PDF_MEDIA_TYPE = 'application/pdf';
const PDF_SUFFIX = '.pdf';

export function fileScope(path: string): FileScope {
  const [top, id, ...rest] = path.split('/');
  const owned = id !== undefined && ULID.test(id) && rest.length > 0;
  if (owned && top === 'agents') {
    return { scope: 'agent_folder', agentId: id, threadId: null, taint: [] };
  }
  if (owned && top === 'uploads') {
    return { scope: 'upload', agentId: null, threadId: id, taint: [WEB_TAINT] };
  }
  return { scope: 'shared', agentId: null, threadId: null, taint: [WEB_TAINT] };
}

export function byteCap(contentType: string, path: string): number {
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase();
  const pdf = mediaType === PDF_MEDIA_TYPE || path.toLowerCase().endsWith(PDF_SUFFIX);
  return pdf ? DEFAULT_FILE_TEXT_LIMITS.maxPdfBytes : DEFAULT_FILE_TEXT_LIMITS.maxTextBytes;
}

export async function readCapped(stream: Readable, cap: number): Promise<Uint8Array | 'over'> {
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of stream) {
      const buf = Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array);
      size += buf.length;
      if (size > cap) return 'over';
      parts.push(buf);
    }
  } finally {
    stream.destroy();
  }
  return new Uint8Array(Buffer.concat(parts));
}

async function extract(bytes: Uint8Array, kind: FileKind, ex: FileExtractors): Promise<string> {
  if (kind !== 'pdf') {
    const out = await (ex.text ?? fileText)(bytes, kind);
    return 'text' in out ? out.text : '';
  }
  const out = await (ex.pdf ?? pdfText)(bytes);
  if (typeof out === 'string' || out.text.trim() === '') return '';
  return out.text;
}

async function fileBody(
  store: SharedFilesStore,
  row: FileRow,
  ex: FileExtractors,
): Promise<string | 'retry'> {
  const cap = byteCap(row.content_type, row.path);
  if (row.size_bytes > cap) return '';
  let bytes: Uint8Array | 'over';
  try {
    bytes = await readCapped(await store.get(row.object_key), cap);
  } catch {
    return 'retry';
  }
  if (bytes === 'over') return '';
  return extract(bytes, kindOf(row.content_type, row.path, bytes), ex);
}

function fileDoc(row: FileRow, text: string): SourceDocument {
  return {
    ...fileScope(row.path),
    trust: 'untrusted',
    title: row.path,
    text,
    at: row.updated_at,
    sourcePath: row.path,
    fileSha256: row.sha256,
  };
}

async function prepareRow(
  store: SharedFilesStore,
  userId: string,
  row: FileRow | undefined,
  deps: PrepareDeps,
): Promise<Prepared> {
  if (row === undefined) return 'gone';
  const base = { sha256: row.sha256, path: row.path };
  if (!ownsKey(userId, row.object_key)) {
    const refused = { event: 'retrieval.index.file_key_refused', userId, fileId: row.id };
    deps.logger?.warn(refused, 'file object key refused; indexed by its path only');
    return { ...base, doc: fileDoc(row, '') };
  }
  const text = await fileBody(store, row, deps.extract ?? {});
  return text === 'retry' ? 'retry' : { ...base, doc: fileDoc(row, text) };
}

async function mapLimited<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export async function prepareFiles(
  pool: pg.Pool,
  store: SharedFilesStore,
  userId: string,
  fileIds: string[],
  deps: PrepareDeps = {},
): Promise<Map<string, Prepared>> {
  if (fileIds.length === 0) return new Map();
  const rows = await withUserContext(pool, userId, async (c) => {
    await c.query(LOCK_TIMEOUT_SQL);
    return (await c.query<FileRow>(ROWS_SQL, [fileIds])).rows;
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const prep = (id: string): Promise<Prepared> => prepareRow(store, userId, byId.get(id), deps);
  const prepared = await mapLimited(fileIds, PREPARE_CONCURRENCY, prep);
  return new Map(fileIds.map((id, i) => [id, prepared[i]!]));
}

export async function prepareFile(
  pool: pg.Pool,
  store: SharedFilesStore,
  userId: string,
  fileId: string,
  deps: PrepareDeps = {},
): Promise<Prepared> {
  return (await prepareFiles(pool, store, userId, [fileId], deps)).get(fileId)!;
}

export async function loadPreparedFile(
  c: Db,
  fileId: string,
  prepared: Prepared | undefined,
): Promise<LoadedSource> {
  const row = (await c.query<{ sha256: string; path: string }>(CURRENT_SQL, [fileId])).rows[0];
  if (!row) return 'gone';
  if (prepared === 'retry') return 'retry';
  if (prepared === undefined || prepared === 'gone') return 'stale';
  const same = prepared.sha256 === row.sha256 && prepared.path === row.path;
  return same ? prepared.doc : 'stale';
}

export function batchLoader(prepared: Map<string, Prepared> | null): SourceLoader {
  return (c, source, id) => {
    if (source !== 'file') return loadSource(c, source, id);
    return prepared === null ? Promise.resolve('gone') : loadPreparedFile(c, id, prepared.get(id));
  };
}
