import { createHash } from 'node:crypto';
import type pg from 'pg';
import { ulid } from 'ulid';
import {
  COLUMNS,
  DEFAULT_SHARED_LIST_LIMIT,
  MAX_SHARED_FILE_BYTES,
  MAX_SHARED_LIST_LIMIT,
  SharedFileNotFoundError,
  SharedFileQuotaExceededError,
  SharedFileTooLargeError,
  audit,
  checkVersion,
  discard,
  identity,
  isDiscardable,
  lockByPath,
  lockUser,
  recordRelease,
  rethrowUnique,
  toFile,
  type Row,
  type SharedFile,
  type SharedFileActor,
  type SharedFilesDeps,
} from './shared-files-core.js';
import { normalizeSharedPath } from './shared-path.js';
import { withUserContext } from './with-user-context.js';

export * from './shared-files-core.js';

const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

const UPDATE_BODY_SQL = `UPDATE computer.shared_file
  SET object_key = $2, size_bytes = $3, content_type = $4, sha256 = $5,
      version = version + 1, updated_by = $6, updated_at = now()
  WHERE id = $1 RETURNING ${COLUMNS}`;
const INSERT_SQL = `INSERT INTO computer.shared_file
  (id, user_id, path, object_key, size_bytes, content_type, sha256, updated_by)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${COLUMNS}`;
const USAGE_EXCLUDING_SQL = `SELECT COALESCE(SUM(size_bytes), 0)::text AS used
  FROM computer.shared_file WHERE user_id = $1 AND id IS DISTINCT FROM $2::text`;
const MOVE_SQL = `UPDATE computer.shared_file
  SET path = $2, version = version + 1, updated_by = $3, updated_at = now()
  WHERE id = $1 RETURNING ${COLUMNS}`;

export interface PutSharedFileInput {
  userId: string;
  path: string;
  body: Uint8Array;
  contentType?: string;
  actor: SharedFileActor;
  expectedVersion?: number;
  quotaBytes?: number;
}

interface PutPlan {
  input: PutSharedFileInput;
  path: string;
  objectKey: string;
  contentType: string;
  sha256: string;
}

interface PutState {
  uploaded: boolean;
  superseded: string | null;
}

function writeStatement(current: SharedFile | null, plan: PutPlan): [string, unknown[]] {
  const { input, path, objectKey, contentType, sha256 } = plan;
  const source = identity(input.actor).source;
  const size = input.body.byteLength;
  if (current) {
    return [UPDATE_BODY_SQL, [current.id, objectKey, size, contentType, sha256, source]];
  }
  const id = ulid();
  return [INSERT_SQL, [id, input.userId, path, objectKey, size, contentType, sha256, source]];
}

async function writeRow(
  client: pg.PoolClient,
  current: SharedFile | null,
  plan: PutPlan,
): Promise<Row> {
  const [sql, params] = writeStatement(current, plan);
  try {
    const row = (await client.query<Row>(sql, params)).rows[0];
    if (!row) throw new Error('shared files: write returned no row');
    return row;
  } catch (error) {
    return rethrowUnique(error, plan.path);
  }
}

async function enforceQuota(
  client: pg.PoolClient,
  plan: PutPlan,
  current: SharedFile | null,
): Promise<void> {
  const { quotaBytes, userId, body } = plan.input;
  if (quotaBytes === undefined) return;
  const res = await client.query<{ used: string }>(USAGE_EXCLUDING_SQL, [
    userId,
    current?.id ?? null,
  ]);
  if (Number(res.rows[0]?.used ?? 0) + body.byteLength > quotaBytes) {
    throw new SharedFileQuotaExceededError(quotaBytes);
  }
}

export interface PutSharedFileResult {
  file: SharedFile;
  created: boolean;
}

async function putInTx(
  client: pg.PoolClient,
  plan: PutPlan,
  state: PutState,
): Promise<PutSharedFileResult> {
  const { input, path } = plan;
  await lockUser(client, input.userId);
  const current = await lockByPath(client, input.userId, path);
  checkVersion(path, current, input.expectedVersion);
  await enforceQuota(client, plan, current);
  const saved = toFile(await writeRow(client, current, plan));
  if (current) await recordRelease(client, input.userId, current.objectKey);
  if (current && (await isDiscardable(client, input.userId, current.objectKey))) {
    state.superseded = current.objectKey;
  }
  const type = current ? 'shared_file.updated' : 'shared_file.created';
  await audit(client, input.userId, input.actor, type, {
    path,
    version: saved.version,
    size_bytes: saved.sizeBytes,
    sha256: saved.sha256,
    content_type: saved.contentType,
  });
  return { file: saved, created: current === null };
}

function buildPlan(input: PutSharedFileInput): PutPlan {
  const path = normalizeSharedPath(input.path);
  if (input.body.byteLength > MAX_SHARED_FILE_BYTES) {
    throw new SharedFileTooLargeError(input.body.byteLength);
  }
  identity(input.actor);
  return {
    input,
    path,
    objectKey: `${input.userId}/${ulid()}`,
    contentType: input.contentType ?? DEFAULT_CONTENT_TYPE,
    sha256: createHash('sha256').update(input.body).digest('hex'),
  };
}

export async function putSharedFileDetailed(
  deps: SharedFilesDeps,
  input: PutSharedFileInput,
): Promise<PutSharedFileResult> {
  const plan = buildPlan(input);
  const state: PutState = { uploaded: false, superseded: null };
  try {
    await deps.store.put(plan.objectKey, input.body, plan.contentType);
    state.uploaded = true;
    const result = await withUserContext(deps.pool, input.userId, (client) =>
      putInTx(client, plan, state),
    );
    if (state.superseded !== null) await discard(deps, state.superseded);
    return result;
  } catch (error) {
    if (state.uploaded) await discard(deps, plan.objectKey);
    throw error;
  }
}

export async function putSharedFile(
  deps: SharedFilesDeps,
  input: PutSharedFileInput,
): Promise<SharedFile> {
  return (await putSharedFileDetailed(deps, input)).file;
}

export interface MoveSharedFileInput {
  userId: string;
  from: string;
  to: string;
  actor: SharedFileActor;
  expectedVersion?: number;
}

async function moveInTx(
  client: pg.PoolClient,
  input: MoveSharedFileInput,
  from: string,
  to: string,
): Promise<SharedFile> {
  await lockUser(client, input.userId);
  const current = await lockByPath(client, input.userId, from);
  if (!current) throw new SharedFileNotFoundError(from);
  checkVersion(from, current, input.expectedVersion);
  if (from === to) return current;
  const source = identity(input.actor).source;
  const res = await client
    .query<Row>(MOVE_SQL, [current.id, to, source])
    .catch((error: unknown) => rethrowUnique(error, to));
  const row = res.rows[0];
  if (!row) throw new Error('shared files: move returned no row');
  const moved = toFile(row);
  await audit(client, input.userId, input.actor, 'shared_file.moved', {
    from,
    to,
    version: moved.version,
  });
  return moved;
}

export async function moveSharedFile(
  deps: SharedFilesDeps,
  input: MoveSharedFileInput,
): Promise<SharedFile> {
  const from = normalizeSharedPath(input.from);
  const to = normalizeSharedPath(input.to);
  identity(input.actor);
  return withUserContext(deps.pool, input.userId, (client) => moveInTx(client, input, from, to));
}

export interface DeleteSharedFileInput {
  userId: string;
  path: string;
  actor: SharedFileActor;
  expectedVersion?: number;
}

async function deleteInTx(
  client: pg.PoolClient,
  input: DeleteSharedFileInput,
  path: string,
): Promise<{ deleted: SharedFile; discardable: boolean }> {
  await lockUser(client, input.userId);
  const current = await lockByPath(client, input.userId, path);
  if (!current) throw new SharedFileNotFoundError(path);
  checkVersion(path, current, input.expectedVersion);
  await client.query('DELETE FROM computer.shared_file WHERE id = $1', [current.id]);
  await recordRelease(client, input.userId, current.objectKey);
  const discardable = await isDiscardable(client, input.userId, current.objectKey);
  await audit(client, input.userId, input.actor, 'shared_file.deleted', {
    path,
    version: current.version,
    size_bytes: current.sizeBytes,
    sha256: current.sha256,
  });
  return { deleted: current, discardable };
}

export async function deleteSharedFile(
  deps: SharedFilesDeps,
  input: DeleteSharedFileInput,
): Promise<SharedFile> {
  const path = normalizeSharedPath(input.path);
  identity(input.actor);
  const { deleted, discardable } = await withUserContext(deps.pool, input.userId, (client) =>
    deleteInTx(client, input, path),
  );
  if (discardable) await discard(deps, deleted.objectKey);
  return deleted;
}

export interface ListSharedFilesOptions {
  folder?: string;
  after?: string;
  limit?: number;
}

const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

function listQuery(
  userId: string,
  options: ListSharedFilesOptions,
): { sql: string; params: unknown[] } {
  const limit = Math.trunc(options.limit ?? DEFAULT_SHARED_LIST_LIMIT);
  const params: unknown[] = [userId];
  const where = ['user_id = $1'];
  if (options.folder !== undefined) {
    params.push(`${escapeLike(normalizeSharedPath(options.folder))}/%`);
    where.push(`path LIKE $${params.length} ESCAPE '\\'`);
  }
  if (options.after !== undefined) {
    params.push(options.after);
    where.push(`path COLLATE "C" > $${params.length} COLLATE "C"`);
  }
  params.push(Math.min(Math.max(limit, 1), MAX_SHARED_LIST_LIMIT));
  const sql = `SELECT ${COLUMNS} FROM computer.shared_file WHERE ${where.join(' AND ')}
    ORDER BY path COLLATE "C" LIMIT $${params.length}`;
  return { sql, params };
}

export async function listSharedFiles(
  pool: pg.Pool,
  userId: string,
  options: ListSharedFilesOptions = {},
): Promise<SharedFile[]> {
  const { sql, params } = listQuery(userId, options);
  return withUserContext(pool, userId, async (client) => {
    const res = await client.query<Row>(sql, params);
    return res.rows.map(toFile);
  });
}
