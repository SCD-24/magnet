import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter, HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { MemoryAdmin, MemoryRecordSchema } from '@magnet/guard-proto';
import { invalidArgument, requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid as newUlid } from 'ulid';
import { ULID_PATTERN } from './context.js';

/** platform-api is the only caller of MemoryAdmin. */
export const ADMIN_CALLERS = [spiffeId('platform-api')] as const;
/** Kinds allowed by the CHECK constraint in db/migrations/0009_memory.sql. */
export const MEMORY_KINDS = [
  'profile',
  'preference',
  'fact',
  'goal',
  'experience',
  'project',
] as const;
/** Maximum content length in characters. */
export const MAX_CONTENT_CHARS = 2000;
/** Maximum private memories per agent (trusted and untrusted). */
export const MAX_PRIVATE_ITEMS = 200;
/** Page size when the request leaves it unset. */
export const DEFAULT_PAGE_SIZE = 50;
/** Upper bound on page_size. */
export const MAX_PAGE_SIZE = 100;

const TOKEN_PATTERN = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|([0-7][0-9A-HJKMNP-TV-Z]{25})$/;
const COLUMNS = `id, agent_id, scope, kind, content, trust, source, version, created_at, updated_at,
  to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_key`;

interface Row {
  id: string;
  agent_id: string | null;
  scope: string;
  kind: string;
  content: string | null;
  trust: string;
  source: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  updated_key: string;
}

const notFound = (): ConnectError => new ConnectError('not_found', Code.NotFound);

function checkId(name: string, value: string): void {
  if (!ULID_PATTERN.test(value)) throw invalidArgument(`${name} must be a ULID`);
}

function checkKind(kind: string): void {
  if (!(MEMORY_KINDS as readonly string[]).includes(kind)) {
    throw invalidArgument(`kind must be one of ${MEMORY_KINDS.join(', ')}`);
  }
}

function checkContent(content: string): void {
  if (content.trim() === '') throw invalidArgument('content must not be empty');
  if (content.length > MAX_CONTENT_CHARS) {
    throw invalidArgument(`content must be at most ${String(MAX_CONTENT_CHARS)} characters`);
  }
  // Postgres text cannot store NUL.
  if (content.includes('\u0000')) throw invalidArgument('content must not contain NUL');
}

function toRecord(r: Row) {
  return {
    id: r.id,
    agentId: r.agent_id ?? '',
    scope: r.scope,
    kind: r.kind,
    content: r.content ?? '',
    trust: r.trust,
    source: r.source ?? '',
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function encodeToken(row: Row): string {
  return Buffer.from(`${row.updated_key}|${row.id}`, 'utf8').toString('base64url');
}

function decodeToken(token: string): { updated: string; id: string } {
  const m = TOKEN_PATTERN.exec(Buffer.from(token, 'base64url').toString('utf8'));
  if (m === null) throw invalidArgument('invalid page_token');
  const [, updated, id] = m as unknown as [string, string, string];
  return { updated, id };
}

function pageSize(requested: number): number {
  if (requested < 0) throw invalidArgument('page_size must not be negative');
  if (requested === 0) return DEFAULT_PAGE_SIZE;
  return Math.min(requested, MAX_PAGE_SIZE);
}

interface ListReq {
  userId: string;
  agentId: string;
  pageSize: number;
  pageToken: string;
}
interface CreateReq {
  userId: string;
  agentId: string;
  kind: string;
  content: string;
}
interface UpdateReq {
  userId: string;
  memoryId: string;
  expectedVersion: number;
  kind?: string | undefined;
  content?: string | undefined;
  agentId: string;
}
interface DeleteReq {
  userId: string;
  memoryId: string;
  agentId: string;
}

async function list(pool: pg.Pool, req: ListReq) {
  checkId('user_id', req.userId);
  checkId('agent_id', req.agentId);
  const size = pageSize(req.pageSize);
  const after = req.pageToken === '' ? undefined : decodeToken(req.pageToken);
  const params: unknown[] = [req.agentId, size + 1];
  const cursor = after === undefined ? '' : 'AND (updated_at, id) < ($3::timestamptz, $4)';
  if (after !== undefined) params.push(after.updated, after.id);
  const rows = await withUserContext(pool, req.userId, async (c) => {
    const res = await c.query<Row>(
      `SELECT ${COLUMNS} FROM memory.memory_item
       WHERE scope = 'private' AND agent_id = $1 ${cursor}
       ORDER BY updated_at DESC, id DESC LIMIT $2`,
      params,
    );
    return res.rows;
  });
  const page = rows.slice(0, size);
  const last = page[page.length - 1];
  return {
    items: page.map(toRecord),
    nextPageToken: rows.length > size && last !== undefined ? encodeToken(last) : '',
  };
}

async function create(pool: pg.Pool, req: CreateReq) {
  checkId('user_id', req.userId);
  checkId('agent_id', req.agentId);
  checkKind(req.kind);
  checkContent(req.content);
  const row = await withUserContext(pool, req.userId, async (c) => {
    // Serialise creates per agent so concurrent requests cannot overshoot the limit.
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [req.agentId]);
    const count = await c.query<{ n: string }>(
      "SELECT count(*) AS n FROM memory.memory_item WHERE scope = 'private' AND agent_id = $1",
      [req.agentId],
    );
    if (Number(count.rows[0]?.n ?? 0) >= MAX_PRIVATE_ITEMS) {
      throw new ConnectError('memory_limit_reached', Code.ResourceExhausted);
    }
    const res = await c.query<Row>(
      `INSERT INTO memory.memory_item
         (id, scope, agent_id, source, trust, content, user_id, kind, confidence, updated_at)
       VALUES ($1, 'private', $2, 'user', 'trusted', $3, $4, $5, 1.0, now())
       RETURNING ${COLUMNS}`,
      [newUlid(), req.agentId, req.content, req.userId, req.kind],
    );
    return res.rows[0] as Row;
  });
  return toRecord(row);
}

function versionConflict(current: Row): ConnectError {
  return new ConnectError('version_conflict', Code.Aborted, undefined, [
    { desc: MemoryRecordSchema, value: toRecord(current) },
  ]);
}

function checkUpdate(req: UpdateReq): void {
  checkId('user_id', req.userId);
  checkId('memory_id', req.memoryId);
  if (req.agentId !== '') checkId('agent_id', req.agentId);
  if (!Number.isInteger(req.expectedVersion) || req.expectedVersion < 1) {
    throw invalidArgument('expected_version must be a positive integer');
  }
  if (req.kind === undefined && req.content === undefined)
    throw invalidArgument('nothing to update');
  if (req.kind !== undefined) checkKind(req.kind);
  if (req.content !== undefined) checkContent(req.content);
}

const UPDATE_SCOPE = `id = $1 AND scope = 'private' AND ($2::text = '' OR agent_id::text = $2::text)`;

async function applyUpdate(c: pg.PoolClient, req: UpdateReq): Promise<Row> {
  const res = await c.query<Row>(
    `UPDATE memory.memory_item
     SET kind = COALESCE($4::text, kind), content = COALESCE($5::text, content),
         version = version + 1, updated_at = now()
     WHERE ${UPDATE_SCOPE} AND version = $3
     RETURNING ${COLUMNS}`,
    [req.memoryId, req.agentId, req.expectedVersion, req.kind ?? null, req.content ?? null],
  );
  if (res.rows[0] !== undefined) return res.rows[0];
  const cur = await c.query<Row>(
    `SELECT ${COLUMNS} FROM memory.memory_item WHERE ${UPDATE_SCOPE}`,
    [req.memoryId, req.agentId],
  );
  if (cur.rows[0] === undefined) throw notFound();
  throw versionConflict(cur.rows[0]);
}

async function update(pool: pg.Pool, req: UpdateReq) {
  checkUpdate(req);
  return toRecord(await withUserContext(pool, req.userId, (c) => applyUpdate(c, req)));
}

async function remove(pool: pg.Pool, req: DeleteReq) {
  checkId('user_id', req.userId);
  checkId('memory_id', req.memoryId);
  if (req.agentId !== '') checkId('agent_id', req.agentId);
  const deleted = await withUserContext(pool, req.userId, async (c) => {
    const res = await c.query(
      `DELETE FROM memory.memory_item
       WHERE id = $1 AND scope = 'private' AND ($2::text = '' OR agent_id::text = $2::text)`,
      [req.memoryId, req.agentId],
    );
    return res.rowCount ?? 0;
  });
  if (deleted === 0) throw notFound();
  return {};
}

/**
 * Build the MemoryAdmin RPC handlers (RLS-scoped per user, platform-api callers only).
 * @param pool - pg pool used for all queries.
 * @returns handler implementations for the MemoryAdmin service.
 */
export function createAdminHandlers(pool: pg.Pool) {
  const guard =
    <Req, Res>(run: (p: pg.Pool, req: Req) => Promise<Res>) =>
    async (req: Req, ctx: HandlerContext): Promise<Res> => {
      requireCaller(ctx, ADMIN_CALLERS);
      return run(pool, req);
    };
  return {
    listMemories: guard(list),
    createMemory: guard(create),
    updateMemory: guard(update),
    deleteMemory: guard(remove),
  };
}

/**
 * Register the MemoryAdmin service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers.
 */
export function registerAdmin(router: ConnectRouter, pool: pg.Pool): void {
  router.service(MemoryAdmin, createAdminHandlers(pool));
}
