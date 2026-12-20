import { mergePart, toDocument } from './vault-document.js';
import type { AuthMode, ConnectionDocument } from './vault-document.js';
import type { Credential } from './vault.js';

export type Call = (
  kind: string,
  path: string,
  method: string,
  body?: object,
  signal?: AbortSignal,
) => Promise<Response>;

export const CAS_MAX_ATTEMPTS = 5;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;

export class ConnectionWriteConflictError extends Error {
  constructor() {
    super('vault write conflict: retries exhausted');
    this.name = 'ConnectionWriteConflictError';
  }
}

export class AuthModeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthModeUnavailableError';
  }
}

export type DocumentChange = (
  doc: ConnectionDocument | undefined,
) => ConnectionDocument | undefined;

export interface ReauthMarker {
  markNeedsReauth(userId: string, provider: string, accessToken: string): Promise<void>;
}

type KvBody =
  | {
      errors?: unknown;
      data?: { data?: Record<string, unknown> | null; metadata?: { version?: unknown } } | null;
    }
  | null
  | undefined;

const versionOf = (body: KvBody): number | undefined => {
  const version = body?.data?.metadata?.version;
  return typeof version === 'number' ? version : undefined;
};

function isMissing(body: KvBody): boolean {
  if (body === undefined || body === null || typeof body !== 'object') return false;
  const { errors } = body;
  return errors === undefined || (Array.isArray(errors) && errors.length === 0);
}

export async function readVersioned(
  call: Call,
  path: string,
): Promise<{ data: Record<string, unknown> | undefined; version: number }> {
  const res = await call('data', path, 'GET');
  const body = (await res.json().catch(() => undefined)) as KvBody;
  if (res.status === HTTP_NOT_FOUND && isMissing(body)) {
    return { data: undefined, version: versionOf(body) ?? 0 };
  }
  if (!res.ok) throw new Error(`vault read failed: HTTP ${res.status}`);
  const version = versionOf(body);
  if (version === undefined) throw new Error('vault read failed: missing version');
  return { data: body?.data?.data ?? undefined, version };
}

export async function casWrite(
  call: Call,
  path: string,
  data: object,
  cas: number,
): Promise<boolean> {
  const res = await call('data', path, 'POST', { options: { cas }, data });
  if (res.status === HTTP_BAD_REQUEST) return false;
  if (!res.ok) throw new Error(`vault write failed: HTTP ${res.status}`);
  return true;
}

export async function casUpdate(
  call: Call,
  path: string,
  change: DocumentChange,
): Promise<ConnectionDocument | undefined> {
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt += 1) {
    const { data, version } = await readVersioned(call, path);
    const read = toDocument(data);
    const doc = change(read);
    if (doc === undefined) return read;
    if (await casWrite(call, path, doc, version)) return doc;
  }
  throw new ConnectionWriteConflictError();
}

export function putPart(cred: Credential): DocumentChange {
  return (doc) => mergePart(doc, cred);
}

export function withMode(authMode: AuthMode): DocumentChange {
  return (doc) => {
    if (doc === undefined) throw new AuthModeUnavailableError('connection not found');
    const part = authMode === 'api_key' ? doc.apiKey : doc.subscription;
    if (part === undefined) throw new AuthModeUnavailableError('credential for mode not stored');
    return { ...doc, authMode };
  };
}

export function markReauth(accessToken: string): DocumentChange {
  return (doc) => {
    const sub = doc?.subscription;
    if (doc === undefined || sub?.accessToken !== accessToken) return undefined;
    return { ...doc, subscription: { ...sub, status: 'needs_reauth' } };
  };
}
