import type pg from 'pg';
import { ulid } from 'ulid';

const KIB = 1024;
const MIB = KIB * KIB;
const MAX_FILE_MIB = 100;
const DEFAULT_LIST_LIMIT_ROWS = 100;
const MAX_LIST_LIMIT_ROWS = 500;

/** Largest accepted file body (bytes). */
export const MAX_SHARED_FILE_BYTES = MAX_FILE_MIB * MIB;
/** Rows one list call returns when no limit is given. */
export const DEFAULT_SHARED_LIST_LIMIT = DEFAULT_LIST_LIMIT_ROWS;
/** Most rows one list call returns. */
export const MAX_SHARED_LIST_LIMIT = MAX_LIST_LIMIT_ROWS;
/** Object bucket that holds shared file bytes. */
export const SHARED_BUCKET = 'magnet-shared';

const PG_UNIQUE_VIOLATION = '23505';
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
/** Key of an object a VM commits by content (services/computer-runtime/src/presign.rs). */
const CONTENT_ADDRESSED_KEY_RE = /^shared\/[^/]+\/[^/]+\/[0-9a-f]{64}$/;

/** Byte storage behind the shared folder (the `magnet-shared` bucket in production). */
export interface SharedObjectStore {
  /** Store `body` under `key`, replacing any existing object. */
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  /** Remove the object under `key`; removing a missing key is not an error. */
  delete(key: string): Promise<void>;
}

/**
 * Who performs a mutation. Audit events carry this as `trust` and `source`, and the database
 * role used by the pool must match (platform_api_files for `user`, computer_service for `agent`).
 */
export type SharedFileActor = { kind: 'user' } | { kind: 'agent'; agentId: string };

/** A row of computer.shared_file. */
export interface SharedFile {
  id: string;
  userId: string;
  path: string;
  objectKey: string;
  sizeBytes: number;
  contentType: string;
  sha256: string;
  version: number;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Dependencies of the shared-file operations. */
export interface SharedFilesDeps {
  pool: pg.Pool;
  store: SharedObjectStore;
  /**
   * Called when an object could not be removed after its row was changed or deleted, so the
   * operator can reclaim the orphan. Never called for a successful removal.
   */
  onOrphan?: ((key: string, error: unknown) => void) | undefined;
}

/** The target path is missing. */
export class SharedFileNotFoundError extends Error {
  constructor(path: string) {
    super(`shared file not found: ${path}`);
    this.name = 'SharedFileNotFoundError';
  }
}

/** `expectedVersion` did not match, or the destination path is already taken. */
export class SharedFileConflictError extends Error {
  readonly path: string;
  readonly actualVersion: number | null;

  constructor(path: string, actualVersion: number | null, message: string) {
    super(message);
    this.name = 'SharedFileConflictError';
    this.path = path;
    this.actualVersion = actualVersion;
  }
}

/** The body exceeds {@link MAX_SHARED_FILE_BYTES}. */
export class SharedFileTooLargeError extends Error {
  constructor(size: number) {
    super(`shared file is ${size} bytes; the limit is ${MAX_SHARED_FILE_BYTES}`);
    this.name = 'SharedFileTooLargeError';
  }
}

/** The write would take the tenant past its storage quota. */
export class SharedFileQuotaExceededError extends Error {
  constructor(quotaBytes: number) {
    super(`shared folder quota of ${quotaBytes} bytes exceeded`);
    this.name = 'SharedFileQuotaExceededError';
  }
}

/** Column list shared by every statement that returns a {@link SharedFile}. */
export const COLUMNS = `id, user_id, path, object_key, size_bytes, content_type, sha256, version,
  updated_by, created_at, updated_at`;

/** Raw computer.shared_file row. */
export interface Row {
  id: string;
  user_id: string;
  path: string;
  object_key: string;
  size_bytes: number;
  content_type: string;
  sha256: string;
  version: number;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

/**
 * Map a database row to the public shape.
 * @param r - raw row.
 * @returns the camel-cased file.
 */
export const toFile = (r: Row): SharedFile => ({
  id: r.id,
  userId: r.user_id,
  path: r.path,
  objectKey: r.object_key,
  sizeBytes: r.size_bytes,
  contentType: r.content_type,
  sha256: r.sha256,
  version: r.version,
  updatedBy: r.updated_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const EVENT_SQL = `INSERT INTO event_log.event
  (id, agent_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, now(), $5, $6, $7)`;

/**
 * Audit identity of an actor.
 * @param actor - who performs the mutation.
 * @returns event source, trust and agent id.
 */
export function identity(actor: SharedFileActor): {
  source: string;
  trust: string;
  agentId: string | null;
} {
  if (actor.kind === 'user') return { source: 'platform-api', trust: 'user', agentId: null };
  if (!ULID_RE.test(actor.agentId)) throw new Error('shared files: agentId must be a ULID');
  return { source: `agent:${actor.agentId}`, trust: 'untrusted', agentId: actor.agentId };
}

/**
 * Append a shared_file.* event in the caller's transaction.
 * @param client - scoped transaction client.
 * @param userId - tenant.
 * @param actor - who acted.
 * @param type - event type.
 * @param payload - event payload (never file content).
 */
export async function audit(
  client: pg.PoolClient,
  userId: string,
  actor: SharedFileActor,
  type: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const who = identity(actor);
  const params = [
    ulid(),
    who.agentId,
    type,
    JSON.stringify(payload),
    userId,
    who.source,
    who.trust,
  ];
  await client.query(EVENT_SQL, params);
}

/**
 * Take the tenant's shared-folder lock for the rest of the transaction. Every writer (and the
 * shared_file triggers) takes it before any row lock, so writers of one tenant cannot deadlock.
 * @param client - scoped transaction client.
 * @param userId - tenant.
 */
export async function lockUser(client: pg.PoolClient, userId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `shared_file_quota:${userId}`,
  ]);
}

/**
 * Whether `key` names a content-addressed object. Rows of identical bytes share such an object,
 * and a VM may reference it without the tenant lock, so it is never deleted inline.
 * @param key - object key.
 * @returns true for `shared/<user>/<agent>/<sha256>`.
 */
const isContentAddressedKey = (key: string): boolean => CONTENT_ADDRESSED_KEY_RE.test(key);

/**
 * Whether any of the tenant's rows still points at `key`.
 * @param client - scoped transaction client.
 * @param userId - tenant.
 * @param key - object key.
 * @returns true when the object is still referenced.
 */
async function objectInUse(client: pg.PoolClient, userId: string, key: string): Promise<boolean> {
  const res = await client.query<{ used: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM computer.shared_file WHERE user_id = $1 AND object_key = $2)
       AS used`,
    [userId, key],
  );
  return res.rows[0]?.used ?? true;
}

/**
 * Whether the object of a changed or deleted row may be removed: it is not content-addressed and
 * no row references it any more. Call under {@link lockUser}, after the row change.
 * @param client - scoped transaction client.
 * @param userId - tenant.
 * @param key - the old object key.
 * @returns true when the caller should discard `key` after commit.
 */
export async function isDiscardable(
  client: pg.PoolClient,
  userId: string,
  key: string,
): Promise<boolean> {
  return !isContentAddressedKey(key) && !(await objectInUse(client, userId, key));
}

const RELEASE_SQL = `INSERT INTO computer.shared_object_release (user_id, object_key, released_at)
  VALUES ($1, $2, clock_timestamp())
  ON CONFLICT (user_id, object_key) DO UPDATE
    SET released_at = EXCLUDED.released_at, delete_after = EXCLUDED.delete_after`;

/**
 * Record that a row of the tenant stopped referring to `key` (the row was deleted, or its
 * object_key changed). An upsert, so releasing a key again moves `released_at` and `delete_after`
 * forward (`delete_after` is the column default of migration 0306: the database clock plus the
 * 7-day retention window, so the window runs from the last release); both times are the database
 * clock. It says only that the key was released, never that nothing references it
 * now: the retention sweep (#1430) re-checks the rows under the same lock. Call under
 * {@link lockUser}, in the transaction that changes the row, so the release and the change
 * commit or roll back together.
 * @param client - scoped transaction client.
 * @param userId - tenant.
 * @param key - the object key the row no longer has.
 */
export async function recordRelease(
  client: pg.PoolClient,
  userId: string,
  key: string,
): Promise<void> {
  await client.query(RELEASE_SQL, [userId, key]);
}

/**
 * Read and row-lock a file by path.
 * @param client - scoped transaction client.
 * @param userId - tenant.
 * @param path - normalised path.
 * @returns the file, or null when absent.
 */
export async function lockByPath(
  client: pg.PoolClient,
  userId: string,
  path: string,
): Promise<SharedFile | null> {
  const res = await client.query<Row>(
    `SELECT ${COLUMNS} FROM computer.shared_file WHERE user_id = $1 AND path = $2 FOR UPDATE`,
    [userId, path],
  );
  const row = res.rows[0];
  return row ? toFile(row) : null;
}

/**
 * Enforce optimistic concurrency (a missing file counts as version 0).
 * @param path - path being changed.
 * @param current - locked file or null.
 * @param expected - caller's expected version; undefined skips the check.
 * @throws SharedFileConflictError when versions differ.
 */
export function checkVersion(
  path: string,
  current: SharedFile | null,
  expected: number | undefined,
): void {
  if (expected === undefined) return;
  const actual = current?.version ?? 0;
  if (actual === expected) return;
  throw new SharedFileConflictError(
    path,
    current?.version ?? null,
    `stale expectedVersion for ${path}: expected ${expected}, found ${actual}`,
  );
}

/**
 * Turn a unique-index violation into a conflict; rethrow anything else.
 * @param error - caught error.
 * @param path - contested path.
 * @returns never.
 */
export function rethrowUnique(error: unknown, path: string): never {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : '';
  if (code === PG_UNIQUE_VIOLATION) {
    throw new SharedFileConflictError(path, null, `shared file already exists: ${path}`);
  }
  throw error;
}

/**
 * Best-effort object removal; an orphaned object is harmless, a failed request is not. A failure
 * is reported to `onOrphan` instead of being thrown.
 * @param deps - object store and orphan hook.
 * @param key - object key.
 */
export const discard = (
  deps: Pick<SharedFilesDeps, 'store' | 'onOrphan'>,
  key: string,
): Promise<void> =>
  deps.store.delete(key).catch((error: unknown) => {
    try {
      deps.onOrphan?.(key, error);
    } catch {
      // a failing hook must not turn a committed change into an error
    }
  });
