import { randomUUID } from 'node:crypto';
import type { SecretSummary } from '@magnet/api-contract/secrets';
import {
  STATUS_BAD_REQUEST,
  STATUS_CONFLICT,
  STATUS_CREATED,
  STATUS_NO_CONTENT,
  STATUS_NOT_FOUND,
  STATUS_OK,
  readBody,
  sendJson,
} from './http.js';
import type { Handler } from './http.js';

const LIST = '/v1/secrets';
const VALUE_PATH = /^\/v1\/secrets\/([^/]+)\/value$/;
const PUBLIC_VALUES_PATH = /^\/v1\/secrets\/([^/]+)\/public-values$/;
const RECORD_PATH = /^\/v1\/secrets\/([^/]+)\/record$/;
const ONE_PATH = /^\/v1\/secrets\/([^/]+)$/;
/** The id of the pending secret seedPendingSecret adds. */
export const SEEDED_SECRET_ID = '00000000-0000-4000-8000-000000000001';

const MIN_HEADERS = 2;
const MAX_HEADERS = 4;
const MIN_SECRET_VALUE_LENGTH = 8;

/** Rows without their values: like the real API, the mock never keeps a secret value. */
let rows: SecretSummary[] = [];
/** The non-secret header values of `headers` secrets, by secret id. */
const publicValues = new Map<string, { name: string; value: string }[]>();

/** Forgets every secret. */
export function resetSecrets(): void {
  rows = [];
  publicValues.clear();
}

/**
 * Adds a pending secret, as the agent's secrets tool would.
 * @param over - fields to change, such as the task that asked.
 * @returns the row.
 */
export function seedPendingSecret(over: Partial<SecretSummary> = {}): SecretSummary {
  const row: SecretSummary = {
    id: SEEDED_SECRET_ID,
    name: 'e2e-token',
    host: 'api.example.com',
    scheme: 'bearer',
    status: 'pending',
    reason: 'To read the e2e fixture',
    requestedByAgent: null,
    taskId: null,
    createdAt: new Date(0).toISOString(),
    setAt: null,
    pathPrefixes: [],
    agentIds: [],
    unscopedDefault: false,
    respectExistingAuth: false,
    askEachTime: false,
    allowUnattended: false,
    injections: [],
    ...over,
  };
  rows.push(row);
  return row;
}

function listed(url: URL): SecretSummary[] {
  const status = url.searchParams.get('status');
  const taskId = url.searchParams.get('taskId');
  return rows.filter(
    (row) => (!status || row.status === status) && (!taskId || row.taskId === taskId),
  );
}

async function bodyOf(req: Parameters<Handler>[0]): Promise<Record<string, unknown>> {
  return JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
}

function refuse(res: Parameters<Handler>[1], status: number, code: string): void {
  sendJson(res, status, { code, message: code.replace(/_/g, ' ') });
}

type Injections = SecretSummary['injections'];

/** Whether `values` has one string per header, each secret one long enough. */
function alignedWith(injections: Injections, values: unknown): values is string[] {
  if (!Array.isArray(values) || values.length !== injections.length) return false;
  return injections.every(({ secret }, index) => {
    const value: unknown = values[index];
    return typeof value === 'string' && value.length >= (secret ? MIN_SECRET_VALUE_LENGTH : 1);
  });
}

/** Keeps only the values of the headers that are not secret. */
function keepPublic(row: SecretSummary, values: string[]): void {
  const kept = row.injections.flatMap(({ name, secret }, index) =>
    secret ? [] : [{ name, value: values[index] as string }],
  );
  publicValues.set(row.id, kept);
}

/** The injections of a create body: none outside `headers`; null when the values do not fit. */
function injectionsOf(body: Record<string, unknown>): Injections | null {
  const { scheme, value, values, injections } = body;
  if (scheme !== 'headers') {
    const single = typeof value === 'string' && value !== '';
    return single && values === undefined && injections === undefined ? [] : null;
  }
  const list = Array.isArray(injections) ? (injections as Injections) : [];
  const counted = list.length >= MIN_HEADERS && list.length <= MAX_HEADERS;
  return counted && value === undefined && alignedWith(list, values) ? list : null;
}

async function create(req: Parameters<Handler>[0], res: Parameters<Handler>[1]): Promise<void> {
  const body = await bodyOf(req);
  const { name, host, scheme } = body as Record<string, string | undefined>;
  const injections = injectionsOf(body);
  if (!name || !host || !scheme || !injections) {
    return refuse(res, STATUS_BAD_REQUEST, 'invalid_body');
  }
  if (rows.some((row) => row.name === name || row.host === host)) {
    return refuse(res, STATUS_CONFLICT, 'secret_conflict');
  }
  const at = new Date().toISOString();
  const row = seedPendingSecret({
    id: randomUUID(),
    ...{ name, host, scheme: scheme as SecretSummary['scheme'], injections },
    ...{ status: 'set', reason: null, createdAt: at, setAt: at },
  });
  if (injections.length > 0) keepPublic(row, body.values as string[]);
  sendJson(res, STATUS_CREATED, row);
}

/** Whether a set-value body fits the stored secret: `values` for `headers`, else `value`. */
function fits(row: SecretSummary, { value, values }: Record<string, unknown>): boolean {
  if (row.scheme === 'headers') {
    return value === undefined && alignedWith(row.injections, values);
  }
  return values === undefined && typeof value === 'string' && value !== '';
}

async function setValue(
  req: Parameters<Handler>[0],
  res: Parameters<Handler>[1],
  id: string,
): Promise<void> {
  const body = await bodyOf(req);
  const row = rows.find((candidate) => candidate.id === id);
  if (!row) return refuse(res, STATUS_NOT_FOUND, 'unknown_secret');
  if (row.status === 'revoked') return refuse(res, STATUS_CONFLICT, 'secret_revoked');
  if (!fits(row, body)) return refuse(res, STATUS_BAD_REQUEST, 'invalid_body');
  row.status = 'set';
  row.setAt = new Date().toISOString();
  if (row.scheme === 'headers') keepPublic(row, body.values as string[]);
  sendJson(res, STATUS_OK, row);
}

function readPublicValues(res: Parameters<Handler>[1], id: string): void {
  const row = rows.find((candidate) => candidate.id === id);
  if (!row) return refuse(res, STATUS_NOT_FOUND, 'unknown_secret');
  if (row.status === 'revoked') return refuse(res, STATUS_CONFLICT, 'secret_revoked');
  const values = row.status === 'set' ? (publicValues.get(id) ?? []) : [];
  sendJson(res, STATUS_OK, { values });
}

function revoke(res: Parameters<Handler>[1], id: string): void {
  const row = rows.find((candidate) => candidate.id === id);
  if (!row) return refuse(res, STATUS_NOT_FOUND, 'unknown_secret');
  row.status = 'revoked';
  res.writeHead(STATUS_NO_CONTENT).end();
}

function deleteRecord(res: Parameters<Handler>[1], id: string): void {
  const row = rows.find((candidate) => candidate.id === id);
  if (!row) return refuse(res, STATUS_NOT_FOUND, 'unknown_secret');
  if (row.status !== 'revoked') return refuse(res, STATUS_CONFLICT, 'secret_not_revoked');
  rows = rows.filter((candidate) => candidate !== row);
  res.writeHead(STATUS_NO_CONTENT).end();
}

/**
 * Serves the secret routes: GET and POST /v1/secrets, PUT /v1/secrets/:id/value,
 * GET /v1/secrets/:id/public-values,
 * DELETE /v1/secrets/:id and DELETE /v1/secrets/:id/record. The list starts empty, so a chat shows no card unless a test seeds one.
 * @param req - the request.
 * @param res - the response.
 * @param url - parsed request URL.
 * @returns true when the route belongs to secrets.
 */
export const handleSecrets: Handler = (req, res, url) => {
  const { pathname } = url;
  const value = req.method === 'PUT' ? VALUE_PATH.exec(pathname) : null;
  const shown = req.method === 'GET' ? PUBLIC_VALUES_PATH.exec(pathname) : null;
  const record = req.method === 'DELETE' ? RECORD_PATH.exec(pathname) : null;
  const one = req.method === 'DELETE' ? ONE_PATH.exec(pathname) : null;
  if (pathname === LIST && req.method === 'GET') sendJson(res, STATUS_OK, listed(url));
  else if (pathname === LIST && req.method === 'POST') void create(req, res);
  else if (value) void setValue(req, res, decodeURIComponent(value[1] as string));
  else if (shown) readPublicValues(res, decodeURIComponent(shown[1] as string));
  else if (record) deleteRecord(res, decodeURIComponent(record[1] as string));
  else if (one) revoke(res, decodeURIComponent(one[1] as string));
  else return false;
  return true;
};
