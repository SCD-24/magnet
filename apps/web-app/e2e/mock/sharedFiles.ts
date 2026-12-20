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

function deleteItem(path: string, version: number | undefined): string {
  const existing = files.get(path);
  if (!existing) return 'not_found';
  if (version !== undefined && existing.version !== version) return 'stale';
  files.delete(path);
  return 'deleted';
}

async function batchDelete(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as {
    items?: { path: string; version?: number }[];
  };
  const items = body.items ?? [];
  const results = items.map(({ path, version }) => ({ path, status: deleteItem(path, version) }));
  sendJson(res, STATUS_OK, { results });
}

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

function handleVerb(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  if (url.pathname === UPLOAD_PATH) void uploadAttachment(req, res, url);
  else if (url.pathname === MOVE_PATH) void move(req, res);
  else if (url.pathname === BATCH_DELETE_PATH) void batchDelete(req, res);
  else return false;
  return true;
}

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

export const handleSharedFilesControl: Handler = (req, res, url) => {
  if (req.method !== 'POST' || url.pathname !== '/__mock/shared-files') return false;
  void seed(req, res);
  return true;
};
