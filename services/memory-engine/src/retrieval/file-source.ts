/**
 * Shared files as an index source: a computer.shared_file row of the user is one `file` source.
 *
 * A file is prepared in two phases. PREPARE runs before a drain transaction: it reads the file
 * rows with a plain SELECT in one short transaction of the user (row-level security), closes it,
 * and only then fetches the bytes from the object store and extracts their text, a PDF only in
 * the child process of pdfText. The object key comes from that row and nothing else, and a key
 * that is not exactly one of the user's key shapes (ownsKey) is never fetched. WRITE runs inside
 * indexOne once the file's queue row is held: loadPreparedFile reads the row again without a lock
 * and hands over the prepared document only while the file still has the same bytes and path.
 * Nothing here locks a source row, and no fetch or child process runs inside a transaction.
 */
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

/** The files source in the (source, id, from) form of SOURCE_ROWS; used only with a store. */
export const FILE_ROWS: readonly [source: string, id: string, from: string] = [
  'file',
  'id',
  'computer.shared_file s WHERE s.user_id = $1::text',
];
/** Most files whose bytes are fetched and extracted at once. */
export const PREPARE_CONCURRENCY = 4;

/** Where a file's chunks belong, from its path alone. */
export interface FileScope {
  scope: ChunkScope;
  agentId: string | null;
  threadId: string | null;
  taint: string[];
}

/** A file prepared for writing: the bytes and path it was prepared from, and its document. */
export interface PreparedFile {
  sha256: string;
  path: string;
  doc: SourceDocument;
}

/** A prepared file; `gone` when its row was missing; `retry` when the store failed. */
export type Prepared = PreparedFile | 'gone' | 'retry';

/** Replaceable text extractors (tests). */
export interface FileExtractors {
  text?: typeof fileText;
  pdf?: typeof pdfText;
}

/** Optional dependencies of prepareFile. */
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

/**
 * The scope of a file from its path: `agents/<agent ULID>/...` is that agent's folder (no taint),
 * `uploads/<thread ULID>/...` is an upload of that thread, anything else is shared; uploads and
 * shared files are tainted `web`.
 * @param path - the file's full path in the shared folder.
 * @returns scope, agent id, thread id and taint.
 */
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

/**
 * Byte cap of a file before its bytes are seen: the PDF cap for a file whose media type or name
 * says PDF, the text cap for every other file.
 * @param contentType - the stored media type.
 * @param path - the file's path.
 * @returns the cap in bytes.
 */
export function byteCap(contentType: string, path: string): number {
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase();
  const pdf = mediaType === PDF_MEDIA_TYPE || path.toLowerCase().endsWith(PDF_SUFFIX);
  return pdf ? DEFAULT_FILE_TEXT_LIMITS.maxPdfBytes : DEFAULT_FILE_TEXT_LIMITS.maxTextBytes;
}

/**
 * Reads a stream up to `cap` bytes and destroys it; `over` as soon as it passes the cap.
 * @param stream - the object's bytes.
 * @param cap - most bytes kept.
 * @returns the bytes, or `over`.
 */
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

/** The text of a file's bytes; '' when it has none. A PDF goes only through pdfText. */
async function extract(bytes: Uint8Array, kind: FileKind, ex: FileExtractors): Promise<string> {
  if (kind !== 'pdf') {
    const out = await (ex.text ?? fileText)(bytes, kind);
    return 'text' in out ? out.text : '';
  }
  const out = await (ex.pdf ?? pdfText)(bytes);
  if (typeof out === 'string' || out.text.trim() === '') return '';
  return out.text;
}

/** The text of a file whose key is the user's: '' past a cap or without text; `retry` on a store failure. */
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

/** The document of a file row with `text` ('' for a file indexed by its path only). */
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

/** Prepares one read row outside every transaction; a refused key is never fetched. */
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

/** Runs `fn` over `items`, at most `limit` at once, keeping the order. */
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

/**
 * Prepares files of a user: reads their rows in one short transaction of the user (plain SELECT,
 * no lock), closes it, then fetches and extracts at most PREPARE_CONCURRENCY files at once.
 * @param pool - connection pool of the service.
 * @param store - the shared-files object store.
 * @param userId - the user whose files these are.
 * @param fileIds - the shared_file row ids.
 * @param deps - optional logger and extractors.
 * @returns each id's prepared file, `gone` or `retry`.
 */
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

/**
 * Prepares one file of a user (see prepareFiles).
 * @param pool - connection pool of the service.
 * @param store - the shared-files object store.
 * @param userId - the user whose file it is.
 * @param fileId - the shared_file row id.
 * @param deps - optional logger and extractors.
 * @returns the prepared file, `gone` when its row is missing, `retry` when the store failed.
 */
export async function prepareFile(
  pool: pg.Pool,
  store: SharedFilesStore,
  userId: string,
  fileId: string,
  deps: PrepareDeps = {},
): Promise<Prepared> {
  return (await prepareFiles(pool, store, userId, [fileId], deps)).get(fileId)!;
}

/**
 * The write-phase read of a file, inside indexOne once its queue row is held: a plain SELECT with
 * no row lock. `gone` when the row is missing; `retry` when preparing it failed; `stale` when it
 * was not prepared or its bytes or path changed since; else the prepared document.
 * @param c - a client inside the user's transaction (app.user_id set).
 * @param fileId - the shared_file row id.
 * @param prepared - what prepareFiles answered for it, if anything.
 * @returns the loaded source.
 */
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

/**
 * The source loader of a drain batch: `file` sources from the prepared files, every other source
 * through loadSource. Without a store (`prepared` null) every file is `gone`, so its chunks and
 * queue row are removed.
 * @param prepared - the batch's prepared files, or null when no store is configured.
 * @returns the loader for indexOne.
 */
export function batchLoader(prepared: Map<string, Prepared> | null): SourceLoader {
  return (c, source, id) => {
    if (source !== 'file') return loadSource(c, source, id);
    return prepared === null ? Promise.resolve('gone') : loadPreparedFile(c, id, prepared.get(id));
  };
}
