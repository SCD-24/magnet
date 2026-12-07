import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  STATUS_BAD_REQUEST,
  STATUS_NOT_FOUND,
  STATUS_NO_CONTENT,
  STATUS_OK,
  sendJson,
  type Handler,
  readBody,
} from './http.js';
import { AGENT_A_ID, fixtureId } from './ids.js';

const FILE_PATH = /^\/v1\/shared-files\/(.+)$/;
const UPLOAD_PATH = '/v1/shared-files:upload';
const MOVE_PATH = '/v1/shared-files:move';
const BATCH_DELETE_PATH = '/v1/shared-files:batchDelete';
const STATUS_CREATED = 201;
const STATUS_CONFLICT = 409;
const STATUS_PRECONDITION_FAILED = 412;
const VERSION_HEADER = /^"(\d+)"$/;

type Kind = 'user' | 'agent';

interface Stored {
  content: Buffer;
  version: number;
  updatedAt: string;
  actor: { kind: Kind; id: string };
}

interface SeedFile {
  path: string;
  content?: string;
  actor?: Kind | { kind: Kind; id: string };
  updatedAt?: string;
}

let files = new Map<string, Stored>();
let attachmentCount = 0;

/** Forgets every shared file. */
export function resetSharedFiles(): void {
  files = new Map();
  attachmentCount = 0;
}

function actorOf(actor: SeedFile['actor']): Stored['actor'] {
  if (typeof actor === 'object') return actor;
  return actor === 'user' ? { kind: 'user', id: 'e2e-user-id' } : { kind: 'agent', id: AGENT_A_ID };
}

function row(path: string, stored: Stored): unknown {
  return {
    path,
    size: stored.content.length,
    sha256: createHash('sha256').update(stored.content).digest('hex'),
    version: stored.version,
    updated_at: stored.updatedAt,
    last_actor: stored.actor,
  };
}

/** Like the server, `prefix` is a folder (trailing slashes ignored): 'a/b' lists only paths under 'a/b/'. */
function inFolder(path: string, prefix: string): boolean {
  const folder = prefix.replace(/\/+$/, '');
  return folder === '' || path.startsWith(`${folder}/`);
}

function list(res: ServerResponse, url: URL): void {
  const prefix = url.searchParams.get('prefix') ?? '';
  const rows = [...files.entries()]
    .filter(([path]) => inFolder(path, prefix))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, stored]) => row(path, stored));
  sendJson(res, STATUS_OK, { files: rows, nextPageToken: null });
}

function download(res: ServerResponse, path: string): void {
  const stored = files.get(path);
  if (!stored) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'not_found', message: 'not found' });
    return;
  }
  res.writeHead(STATUS_OK, {
    'Content-Type': 'application/octet-stream',
    ETag: `"${String(stored.version)}"`,
  });
  res.end(stored.content);
}

async function upload(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const content = Buffer.from(await readBody(req), 'utf8');
  const existing = files.get(path);
  const match = VERSION_HEADER.exec(String(req.headers['if-match'] ?? ''));
  if (req.headers['if-none-match'] === '*' && existing) {
    sendJson(res, STATUS_PRECONDITION_FAILED, { code: 'version_mismatch', message: 'exists' });
    return;
  }
  if (match && existing?.version !== Number(match[1])) {
    sendJson(res, STATUS_PRECONDITION_FAILED, { code: 'version_mismatch', message: 'changed' });
    return;
  }
  const stored: Stored = {
    content,
    version: (existing?.version ?? 0) + 1,
    updatedAt: new Date().toISOString(),
    actor: actorOf('user'),
  };
  files.set(path, stored);
  sendJson(res, STATUS_OK, row(path, stored));
}

/** A chat attachment: the mock, like the server, picks the path under uploads/<thread>/. */
async function uploadAttachment(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const thread = url.searchParams.get('thread');
  const name = url.searchParams.get('name');
  if (!thread || !name) {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'invalid_request', message: 'thread and name' });
    return;
  }
  attachmentCount += 1;
  const path = `uploads/${thread}/${fixtureId('upload', attachmentCount)}-${name}`;
  const stored: Stored = {
    content: Buffer.from(await readBody(req), 'utf8'),
    version: 1,
    updatedAt: new Date().toISOString(),
    actor: actorOf('user'),
  };
  files.set(path, stored);
  sendJson(res, STATUS_CREATED, row(path, stored));
}

function remove(req: IncomingMessage, res: ServerResponse, path: string): void {
  const existing = files.get(path);
  const match = VERSION_HEADER.exec(String(req.headers['if-match'] ?? ''));
  if (!existing) {
    sendJson(res, STATUS_NOT_FOUND, { code: 'not_found', message: 'not found' });
  } else if (match && existing.version !== Number(match[1])) {
    sendJson(res, STATUS_PRECONDITION_FAILED, { code: 'version_mismatch', message: 'changed' });
  } else {
    files.delete(path);
    res.writeHead(STATUS_NO_CONTENT).end();
  }
}

/** One batch delete item, judged like a single DELETE with If-Match. */
function deleteItem(path: string, version: number | undefined): string {
  const existing = files.get(path);
  if (!existing) return 'not_found';
  if (version !== undefined && existing.version !== version) return 'stale';
  files.delete(path);
  return 'deleted';
}

/** POST :batchDelete: one result per item, in order; a failed item does not stop the rest. */
async function batchDelete(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as {
    items?: { path: string; version?: number }[];
  };
  const items = body.items ?? [];
  const results = items.map(({ path, version }) => ({ path, status: deleteItem(path, version) }));
  sendJson(res, STATUS_OK, { results });
}

/** The refusal a move earns, or null when it can happen. */
function moveProblem(
  from: Stored | undefined,
  to: string,
  expected: number | undefined,
): { status: number; code: string } | null {
  if (to.startsWith('uploads/')) return { status: STATUS_BAD_REQUEST, code: 'invalid_path' };
  if (!from) return { status: STATUS_NOT_FOUND, code: 'not_found' };
  if (expected !== undefined && expected !== from.version) {
    return { status: STATUS_PRECONDITION_FAILED, code: 'version_mismatch' };
  }
  if (files.has(to)) return { status: STATUS_CONFLICT, code: 'exists' };
  return null;
}

async function move(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as {
    from: string;
    to: string;
    expected_version?: number;
  };
  const stored = files.get(body.from);
  const problem = moveProblem(stored, body.to, body.expected_version);
  if (problem || !stored) {
    const { status, code } = problem ?? { status: STATUS_NOT_FOUND, code: 'not_found' };
    sendJson(res, status, { code, message: code });
    return;
  }
  const moved: Stored = {
    ...stored,
    version: stored.version + 1,
    updatedAt: new Date().toISOString(),
    actor: actorOf('user'),
  };
  files.delete(body.from);
  files.set(body.to, moved);
  sendJson(res, STATUS_OK, row(body.to, moved));
}

/** The POST routes on `/v1/shared-files:<verb>`; true when one matched. */
function handleVerb(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (url.pathname === UPLOAD_PATH) void uploadAttachment(req, res, url);
  else if (url.pathname === MOVE_PATH) void move(req, res);
  else if (url.pathname === BATCH_DELETE_PATH) void batchDelete(req, res);
  else return false;
  return true;
}

/**
 * Serves /v1/shared-files from memory: list, download, upload with If-None-Match / If-Match, chat
 * attachment upload, delete (honours If-Match), batch delete and move. Requests are already
 * authenticated by the caller.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to shared files.
 */
export const handleSharedFiles: Handler = (req, res, url) => {
  if (url.pathname === '/v1/shared-files' && req.method === 'GET') {
    list(res, url);
    return true;
  }
  if (req.method === 'POST' && handleVerb(req, res, url)) return true;
  const hit = FILE_PATH.exec(url.pathname);
  if (!hit) return false;
  const path = hit[1]?.split('/').map(decodeURIComponent).join('/') ?? '';
  if (req.method === 'GET') download(res, path);
  else if (req.method === 'PUT') void upload(req, res, path);
  else if (req.method === 'DELETE') remove(req, res, path);
  else return false;
  return true;
};

/** Seeding an existing path replaces it as a new version, like a change by someone else. */
function seedOne(entry: SeedFile): void {
  files.set(entry.path, {
    content: Buffer.from(entry.content ?? entry.path, 'utf8'),
    version: (files.get(entry.path)?.version ?? 0) + 1,
    updatedAt: entry.updatedAt ?? new Date().toISOString(),
    actor: actorOf(entry.actor),
  });
}

async function seed(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const body = JSON.parse((await readBody(req)) || '{}') as { files?: SeedFile[] };
    if (!Array.isArray(body.files)) throw new Error('files required');
    body.files.forEach(seedOne);
    res.writeHead(STATUS_NO_CONTENT).end();
  } catch {
    sendJson(res, STATUS_BAD_REQUEST, { code: 'bad_request' });
  }
}

/**
 * Test-only route: POST /__mock/shared-files with { files: [{ path, content?, actor?, updatedAt? }] }
 * adds files (actor 'agent' = the fixture agent, the default, or 'user'); an existing path gets a new
 * version.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to the control.
 */
export const handleSharedFilesControl: Handler = (req, res, url) => {
  if (req.method !== 'POST' || url.pathname !== '/__mock/shared-files') return false;
  void seed(req, res);
  return true;
};
