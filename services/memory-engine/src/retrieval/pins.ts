/**
 * Pinned knowledge: a snapshot of a text a user pins to an agent, from a shared file (its text or
 * its PDF text) or typed in, stored whole in memory.agent_pin and changed only by the user. A pin
 * is untrusted until the user marks it trusted, and untrusted again when a refresh changes its
 * text. Pins are not indexed. No pin text is ever logged.
 */
import type { Readable } from 'node:stream';
import { Code, ConnectError } from '@connectrpc/connect';
import {
  PIN_MAX_CHARS_EACH,
  PIN_MAX_CHARS_TOTAL,
  PIN_MAX_DOCS,
  PIN_PATH_MAX,
  PIN_TITLE_MAX,
} from '@magnet/api-contract/retrieval';
import type { PinErrorCode } from '@magnet/api-contract/retrieval';
import { ObjectStoreError, withUserContext } from '@magnet/db';
import type { SharedFilesStore } from '@magnet/db';
import { invalidArgument } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid as newUlid } from 'ulid';
import { normalise, safeCut } from './chunk.js';
import {
  DEFAULT_FILE_TEXT_LIMITS,
  TEXT_SNIFF_BYTES,
  fileText,
  kindOf,
  ownsKey,
} from './file-text.js';
import type { FileKind } from './file-text.js';
import { pdfText } from './pdf-text.js';
import type { PdfText } from './pdf-text.js';

/** Extracts the text of a PDF; pdfText (a child process) unless a test replaces it. */
export type PdfExtract = (bytes: Uint8Array) => Promise<PdfText>;
/** What a pin is taken from: a shared file by its path, or a typed-in text with its title. */
export type PinSource = { path: string } | { title: string; text: string };

/** The fields of platform.v1.Pin; sourcePath '' means a typed-in text. */
export interface PinMsg {
  id: string;
  title: string;
  sourcePath: string;
  chars: number;
  trusted: boolean;
  changed: boolean;
  pinnedAt: string;
}

/** The fields of platform.v1.Pins. */
export interface PinsMsg {
  pins: PinMsg[];
  usedChars: number;
  maxChars: number;
}

/** One pin as it goes into the prompt (platform.v1.PinnedDoc). */
export interface PinnedDocMsg {
  title: string;
  text: string;
  tainted: boolean;
}

interface PinRow {
  id: string;
  title: string;
  source_path: string | null;
  chars: number;
  trusted: boolean;
  changed: boolean;
  created_at: Date;
}

interface FileRow {
  path: string;
  object_key: string;
  content_type: string;
  size_bytes: number;
  sha256: string;
}

/** The text a pin holds and where it came from. */
interface Snapshot {
  title: string;
  text: string;
  sourcePath: string | null;
  sha256: string | null;
}

const UPLOADS_PREFIX = 'uploads/';
const AGENT_FOLDER = /^agents\/([^/]+)\//;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const NO_HEAD = new Uint8Array();
const LIMITS = DEFAULT_FILE_TEXT_LIMITS;

/** The Connect code each pin refusal is answered with. */
const PIN_CODES: Record<PinErrorCode, Code> = {
  pin_limit: Code.ResourceExhausted,
  pin_too_large: Code.InvalidArgument,
  pin_source_missing: Code.NotFound,
  pin_unreadable: Code.FailedPrecondition,
  pin_not_found: Code.NotFound,
};

const PIN_SQL = `SELECT p.id, p.title, p.source_path, p.chars, p.trusted, p.created_at,
    (p.source_path IS NOT NULL AND f.sha256 IS DISTINCT FROM p.source_sha256) AS changed
  FROM memory.agent_pin p
  LEFT JOIN computer.shared_file f ON f.user_id = p.user_id AND f.path = p.source_path
  WHERE p.agent_id = $1 AND ($2::text IS NULL OR p.id::text = $2::text)
  ORDER BY p.created_at, p.id`;
const FILE_SQL = `SELECT path, object_key, content_type, size_bytes, sha256
  FROM computer.shared_file WHERE user_id = $1 AND path = $2`;
const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('pins:' || $1::text, 0))`;
const USAGE_SQL = `SELECT count(*)::int AS n, coalesce(sum(chars), 0)::int AS used
  FROM memory.agent_pin WHERE agent_id = $1 AND id::text <> $2::text`;
const INSERT_SQL = `INSERT INTO memory.agent_pin
    (id, user_id, agent_id, title, source_path, source_sha256, content, chars, trusted)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false)`;
const SOURCE_SQL = `SELECT source_path FROM memory.agent_pin
  WHERE agent_id = $1 AND id::text = $2::text`;
const REFRESH_SQL = `UPDATE memory.agent_pin
  SET content = $3, chars = $4, source_sha256 = $5, refreshed_at = now(),
      trusted = trusted AND content = $3
  WHERE agent_id = $1 AND id::text = $2::text`;
const PINNED_SQL = `SELECT title, content, trusted FROM memory.agent_pin
  WHERE agent_id = $1 ORDER BY created_at, id`;

/**
 * The error of a pin refusal; its message is the code alone.
 * @param code - one of PIN_ERROR_CODES.
 * @returns the error.
 */
export function pinError(code: PinErrorCode): ConnectError {
  return new ConnectError(code, PIN_CODES[code]);
}

/** The message of a pin row. */
function toPin(r: PinRow): PinMsg {
  const { id, title, chars, trusted, changed } = r;
  const sourcePath = r.source_path ?? '';
  return { id, title, sourcePath, chars, trusted, changed, pinnedAt: r.created_at.toISOString() };
}

/** The pins of `agentId`, or the one pin `pinId`, oldest first. */
async function pinRows(c: pg.ClientBase, agentId: string, pinId: string | null): Promise<PinRow[]> {
  return (await c.query<PinRow>(PIN_SQL, [agentId, pinId])).rows;
}

/**
 * One pin of the agent.
 * @param c - client inside withUserContext of the pin's user.
 * @param agentId - the agent.
 * @param pinId - the pin.
 * @returns the pin.
 * @throws ConnectError pin_not_found when it is not one of the agent's pins.
 */
export async function pinOf(c: pg.ClientBase, agentId: string, pinId: string): Promise<PinMsg> {
  const row = (await pinRows(c, agentId, pinId))[0];
  if (row === undefined) throw pinError('pin_not_found');
  return toPin(row);
}

/**
 * The agent's pins oldest first, each with whether its source file changed (its sha256 differs
 * from the snapshot's, or the file is gone), and the characters they use and may use.
 * @param c - client inside withUserContext of the pins' user.
 * @param agentId - the agent.
 * @returns the Pins fields.
 */
export async function listPins(c: pg.ClientBase, agentId: string): Promise<PinsMsg> {
  const pins = (await pinRows(c, agentId, null)).map(toPin);
  const usedChars = pins.reduce((sum, p) => sum + p.chars, 0);
  return { pins, usedChars, maxChars: PIN_MAX_CHARS_TOTAL };
}

/**
 * The agent's pins as they go into the prompt, in creation order; an untrusted pin is tainted.
 * @param c - client inside withUserContext of the pins' user.
 * @param agentId - the agent.
 * @returns title, text and taint of each pin.
 */
export async function pinnedFor(c: pg.ClientBase, agentId: string): Promise<PinnedDocMsg[]> {
  type Row = { title: string; content: string; trusted: boolean };
  const { rows } = await c.query<Row>(PINNED_SQL, [agentId]);
  return rows.map((r) => ({ title: r.title, text: r.content, tainted: !r.trusted }));
}

/** Refuses a path outside 1..PIN_PATH_MAX, under uploads/ or under another agent's folder. */
function checkPath(path: string, agentId: string): void {
  if (path.length === 0 || path.length > PIN_PATH_MAX) {
    throw invalidArgument(`path must be 1 to ${PIN_PATH_MAX} characters`);
  }
  if (path.startsWith(UPLOADS_PREFIX)) throw pinError('pin_source_missing');
  const folder = AGENT_FOLDER.exec(path)?.[1];
  if (folder !== undefined && folder !== agentId) throw pinError('pin_source_missing');
}

/** The refusal of a failed object-store read: 403 and 404 mean the file is gone. */
function storeFailure(e: unknown): ConnectError {
  const status = e instanceof ObjectStoreError ? e.status : undefined;
  if (status === HTTP_FORBIDDEN || status === HTTP_NOT_FOUND) return pinError('pin_source_missing');
  return new ConnectError('object_store_unavailable', Code.Unavailable);
}

/** At most `limit` + 1 bytes of the object; the stream is destroyed once they are read. */
async function fetchCapped(store: SharedFilesStore, key: string, limit: number): Promise<Buffer> {
  let stream: Readable;
  try {
    stream = await store.get(key);
  } catch (e) {
    throw storeFailure(e);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk as Uint8Array));
      size += (chunk as Uint8Array).length;
      if (size > limit) break;
    }
  } catch (e) {
    throw storeFailure(e);
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks).subarray(0, limit + 1);
}

/** The text of the bytes; a PDF only through `pdf`, never parsed in this process. */
async function extract(bytes: Uint8Array, kind: FileKind, pdf: PdfExtract): Promise<string> {
  if (kind === 'pdf') {
    const out = await pdf(bytes);
    if (typeof out === 'string') throw pinError('pin_unreadable');
    return out.text;
  }
  const out = await fileText(bytes, kind, LIMITS);
  if ('text' in out) return out.text;
  throw pinError(out.skipped === 'too_large' ? 'pin_too_large' : 'pin_unreadable');
}

/**
 * The text of a file row within the byte cap of its kind. The kind is known before the read from
 * the media type and the name; a file read as text whose bytes turn out to be a PDF is still held
 * to the text cap.
 */
async function readText(store: SharedFilesStore, pdf: PdfExtract, row: FileRow): Promise<string> {
  const named = kindOf(row.content_type, row.path, NO_HEAD) === 'pdf';
  const limit = named ? LIMITS.maxPdfBytes : LIMITS.maxTextBytes;
  if (row.size_bytes > limit) throw pinError('pin_too_large');
  const bytes = await fetchCapped(store, row.object_key, limit);
  if (bytes.length > limit) throw pinError('pin_too_large');
  const kind = kindOf(row.content_type, row.path, bytes.subarray(0, TEXT_SNIFF_BYTES));
  return extract(bytes, kind, pdf);
}

/** Normalised text within 1..PIN_MAX_CHARS_EACH; `empty` is thrown for no text. */
function bounded(text: string, empty: () => ConnectError): string {
  const body = normalise(text);
  if (body.trim() === '') throw empty();
  if (body.length > PIN_MAX_CHARS_EACH) throw pinError('pin_too_large');
  return body;
}

/** A file's last path segment, cut to the longest title. */
function titleOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1) || path;
  return name.slice(0, safeCut(name, PIN_TITLE_MAX));
}

/** The object-store reader and PDF extractor a file pin uses. */
interface Reader {
  store: SharedFilesStore | undefined;
  pdf: PdfExtract;
}

/**
 * The snapshot of a shared file of the user. The row, read under the user's RLS, is the only
 * source of the object key; a key that is not one of the user's is refused before any fetch.
 */
async function fileSnapshot(
  pool: pg.Pool,
  reader: Reader,
  ids: { userId: string; agentId: string },
  path: string,
): Promise<Snapshot> {
  checkPath(path, ids.agentId);
  const row = await withUserContext(pool, ids.userId, async (c) => {
    return (await c.query<FileRow>(FILE_SQL, [ids.userId, path])).rows[0];
  });
  if (row === undefined) throw pinError('pin_source_missing');
  if (!ownsKey(ids.userId, row.object_key)) throw pinError('pin_unreadable');
  if (reader.store === undefined) throw pinError('pin_unreadable');
  const text = bounded(await readText(reader.store, reader.pdf, row), () =>
    pinError('pin_unreadable'),
  );
  return { title: titleOf(path), text, sourcePath: path, sha256: row.sha256 };
}

/** The snapshot of a typed-in text with its title. */
function typedSnapshot(title: string, text: string): Snapshot {
  if (title.trim() === '' || title.length > PIN_TITLE_MAX || title.includes('\u0000')) {
    throw invalidArgument(`title must be 1 to ${PIN_TITLE_MAX} characters`);
  }
  const body = bounded(text, () => invalidArgument('text must not be empty'));
  return { title, text: body, sourcePath: null, sha256: null };
}

/**
 * Takes the agent's pin lock and refuses pin_limit when `chars` more characters (and one more
 * pin when `addsPin`) would pass the per-agent caps. Pin `exceptId` is not counted.
 */
async function checkRoom(
  c: pg.ClientBase,
  agentId: string,
  exceptId: string,
  chars: number,
): Promise<void> {
  await c.query(LOCK_SQL, [agentId]);
  const res = await c.query<{ n: number; used: number }>(USAGE_SQL, [agentId, exceptId]);
  const { n, used } = res.rows[0] ?? { n: 0, used: 0 };
  const addsPin = exceptId === '';
  if ((addsPin && n >= PIN_MAX_DOCS) || used + chars > PIN_MAX_CHARS_TOTAL) {
    throw pinError('pin_limit');
  }
}

/**
 * Pin a shared file or a typed-in text to an agent, untrusted. A file is read outside any
 * transaction; the caps are checked and the pin inserted in one transaction under the agent's
 * pin lock, so of two creates that do not both fit exactly one wins.
 * @param pool - pg pool; every statement runs in withUserContext(userId).
 * @param store - the object store of shared files; undefined when none is configured.
 * @param userId - the user.
 * @param agentId - the agent.
 * @param source - `{path}` of a shared file, or `{title, text}`.
 * @param pdf - the PDF extractor; tests replace it.
 * @returns the new pin.
 * @throws ConnectError pin_limit, pin_too_large, pin_source_missing, pin_unreadable, or
 *   InvalidArgument for a bad path, title or text.
 */
export async function createPin(
  pool: pg.Pool,
  store: SharedFilesStore | undefined,
  userId: string,
  agentId: string,
  source: PinSource,
  pdf: PdfExtract = pdfText,
): Promise<PinMsg> {
  const snap =
    'path' in source
      ? await fileSnapshot(pool, { store, pdf }, { userId, agentId }, source.path)
      : typedSnapshot(source.title, source.text);
  const id = newUlid();
  return withUserContext(pool, userId, async (c) => {
    await checkRoom(c, agentId, '', snap.text.length);
    const { title, text, sourcePath, sha256 } = snap;
    const values = [id, userId, agentId, title, sourcePath, sha256, text, text.length];
    await c.query(INSERT_SQL, values);
    return pinOf(c, agentId, id);
  });
}

/**
 * Replace a file pin's snapshot with the file's current text, keeping its id. The pin becomes
 * untrusted whenever its text changes.
 * @param pool - pg pool; every statement runs in withUserContext(userId).
 * @param store - the object store of shared files; undefined when none is configured.
 * @param userId - the user.
 * @param agentId - the agent.
 * @param pinId - the pin.
 * @param pdf - the PDF extractor; tests replace it.
 * @returns the refreshed pin.
 * @throws ConnectError pin_not_found, pin_source_missing (also for a typed-in pin), pin_limit,
 *   pin_too_large or pin_unreadable.
 */
export async function refreshPin(
  pool: pg.Pool,
  store: SharedFilesStore | undefined,
  userId: string,
  agentId: string,
  pinId: string,
  pdf: PdfExtract = pdfText,
): Promise<PinMsg> {
  const path = await withUserContext(pool, userId, async (c) => {
    const row = (await c.query<{ source_path: string | null }>(SOURCE_SQL, [agentId, pinId]))
      .rows[0];
    if (row === undefined) throw pinError('pin_not_found');
    return row.source_path;
  });
  if (path === null) throw pinError('pin_source_missing');
  const snap = await fileSnapshot(pool, { store, pdf }, { userId, agentId }, path);
  return withUserContext(pool, userId, async (c) => {
    await checkRoom(c, agentId, pinId, snap.text.length);
    const values = [agentId, pinId, snap.text, snap.text.length, snap.sha256];
    if ((await c.query(REFRESH_SQL, values)).rowCount === 0) throw pinError('pin_not_found');
    return pinOf(c, agentId, pinId);
  });
}
