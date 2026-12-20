import type pg from 'pg';
import { ulid } from 'ulid';

const KIB = 1024;
const MIB = KIB * KIB;
const MAX_FILE_MIB = 100;
const DEFAULT_LIST_LIMIT_ROWS = 100;
const MAX_LIST_LIMIT_ROWS = 500;

export const MAX_SHARED_FILE_BYTES = MAX_FILE_MIB * MIB;
export const DEFAULT_SHARED_LIST_LIMIT = DEFAULT_LIST_LIMIT_ROWS;
export const MAX_SHARED_LIST_LIMIT = MAX_LIST_LIMIT_ROWS;
export const SHARED_BUCKET = 'magnet-shared';

const PG_UNIQUE_VIOLATION = '23505';
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const CONTENT_ADDRESSED_KEY_RE = /^shared\/[^/]+\/[^/]+\/[0-9a-f]{64}$/;

export interface SharedObjectStore {
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export type SharedFileActor = { kind: 'user' } | { kind: 'agent'; agentId: string };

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

export interface SharedFilesDeps {
  pool: pg.Pool;
  store: SharedObjectStore;
  onOrphan?: ((key: string, error: unknown) => void) | undefined;
}

export class SharedFileNotFoundError extends Error {
  constructor(path: string) {
    super(`shared file not found: ${path}`);
    this.name = 'SharedFileNotFoundError';
  }
}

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

export class SharedFileTooLargeError extends Error {
  constructor(size: number) {
    super(`shared file is ${size} bytes; the limit is ${MAX_SHARED_FILE_BYTES}`);
    this.name = 'SharedFileTooLargeError';
  }
}

export class SharedFileQuotaExceededError extends Error {
  constructor(quotaBytes: number) {
    super(`shared folder quota of ${quotaBytes} bytes exceeded`);
    this.name = 'SharedFileQuotaExceededError';
  }
}

export const COLUMNS = `id, user_id, path, object_key, size_bytes, content_type, sha256, version,
  updated_by, created_at, updated_at`;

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

export function identity(actor: SharedFileActor): {
  source: string;
  trust: string;
  agentId: string | null;
} {
  if (actor.kind === 'user') return { source: 'platform-api', trust: 'user', agentId: null };
  if (!ULID_RE.test(actor.agentId)) throw new Error('shared files: agentId must be a ULID');
  return { source: `agent:${actor.agentId}`, trust: 'untrusted', agentId: actor.agentId };
}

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

export async function lockUser(client: pg.PoolClient, userId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `shared_file_quota:${userId}`,
  ]);
}

const isContentAddressedKey = (key: string): boolean => CONTENT_ADDRESSED_KEY_RE.test(key);

async function objectInUse(client: pg.PoolClient, userId: string, key: string): Promise<boolean> {
  const res = await client.query<{ used: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM computer.shared_file WHERE user_id = $1 AND object_key = $2)
       AS used`,
    [userId, key],
  );
  return res.rows[0]?.used ?? true;
}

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

export async function recordRelease(
  client: pg.PoolClient,
  userId: string,
  key: string,
): Promise<void> {
  await client.query(RELEASE_SQL, [userId, key]);
}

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

export function rethrowUnique(error: unknown, path: string): never {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : '';
  if (code === PG_UNIQUE_VIOLATION) {
    throw new SharedFileConflictError(path, null, `shared file already exists: ${path}`);
  }
  throw error;
}

export const discard = (
  deps: Pick<SharedFilesDeps, 'store' | 'onOrphan'>,
  key: string,
): Promise<void> =>
  deps.store.delete(key).catch((error: unknown) => {
    try {
      deps.onOrphan?.(key, error);
    } catch {}
  });
