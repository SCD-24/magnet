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
import { AGENT_A_ID } from './ids.js';

const FILE_PATH = /^\/v1\/shared-files\/(.+)$/;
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

/** Forgets every shared file. */
export function resetSharedFiles(): void {
  files = new Map();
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

function list(res: ServerResponse, url: URL): void {
  const prefix = url.searchParams.get('prefix') ?? '';
  const rows = [...files.entries()]
    .filter(([path]) => path.startsWith(prefix))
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
  res.writeHead(STATUS_OK, { 'Content-Type': 'application/octet-stream' });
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

function remove(res: ServerResponse, path: string): void {
  const deleted = files.delete(path);
  if (deleted) res.writeHead(STATUS_NO_CONTENT).end();
  else sendJson(res, STATUS_NOT_FOUND, { code: 'not_found', message: 'not found' });
}

/**
 * Serves /v1/shared-files from memory: list, download, upload with If-None-Match / If-Match and
 * delete. Requests are already authenticated by the caller.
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
  const hit = FILE_PATH.exec(url.pathname);
  if (!hit) return false;
  const path = hit[1]?.split('/').map(decodeURIComponent).join('/') ?? '';
  if (req.method === 'GET') download(res, path);
  else if (req.method === 'PUT') void upload(req, res, path);
  else if (req.method === 'DELETE') remove(res, path);
  else return false;
  return true;
};

function seedOne(entry: SeedFile): void {
  files.set(entry.path, {
    content: Buffer.from(entry.content ?? entry.path, 'utf8'),
    version: 1,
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
 * adds files (actor 'agent' = the fixture agent, the default, or 'user').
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
