import { mergePart, toDocument } from './vault-document.js';
import type { AuthMode, ConnectionDocument } from './vault-document.js';
import type { Credential } from './vault.js';

/** One Vault KV v2 request: secret kind (`data`/`metadata`), path, method and optional JSON body. */
export type Call = (
  kind: string,
  path: string,
  method: string,
  body?: object,
  signal?: AbortSignal,
) => Promise<Response>;

/** How many check-and-set writes a connection update tries before giving up. */
export const CAS_MAX_ATTEMPTS = 5;
/** KV v2 answers a check-and-set version mismatch with HTTP 400. */
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;

/** Thrown when every check-and-set attempt lost to a concurrent write; the text is fixed. */
export class ConnectionWriteConflictError extends Error {
  constructor() {
    super('vault write conflict: retries exhausted');
    this.name = 'ConnectionWriteConflictError';
  }
}

/** Thrown when the auth mode cannot change: no connection, or no stored part for that mode. */
export class AuthModeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthModeUnavailableError';
  }
}

/**
 * Turns the freshly read document into the one to write, or undefined to leave it as read
 * (nothing is written); re-run on every attempt.
 */
export type DocumentChange = (
  doc: ConnectionDocument | undefined,
) => ConnectionDocument | undefined;

/** The conditional needs_reauth write of the credential store. */
export interface ReauthMarker {
  /** Mark the subscription needs_reauth in one check-and-set update while it holds `accessToken`. */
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

/** True for KV v2's "secret not found" 404 body (empty or no `errors`), not a misroute. */
function isMissing(body: KvBody): boolean {
  if (body === undefined || body === null || typeof body !== 'object') return false;
  const { errors } = body;
  return errors === undefined || (Array.isArray(errors) && errors.length === 0);
}

/**
 * Read a secret with its KV v2 version. A missing secret reads at the version its metadata
 * still reports (a soft-deleted secret), else 0.
 * @param call - the Vault request function.
 * @param path - the secret path under the mount.
 * @returns the secret data (undefined when missing) and its version.
 */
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

/** Write `data` only while the secret is at version `cas`; false on a version mismatch. */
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

/**
 * Read the connection document with its version, apply `change`, and write it with
 * check-and-set; on a conflict re-read and re-apply, at most CAS_MAX_ATTEMPTS times.
 * @param call - the Vault request function.
 * @param path - the connection document path.
 * @param change - the change to apply to the freshly read document.
 * @returns the written document, or the read one when `change` left it alone.
 */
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

/**
 * A change that stores `cred` as its kind's part, keeping the other part and the mode.
 * @param cred - the credential to store.
 * @returns the document change.
 */
export function putPart(cred: Credential): DocumentChange {
  return (doc) => mergePart(doc, cred);
}

/**
 * A change that sets only the mode; refuses when the document or that mode's part is missing.
 * @param authMode - the mode to use.
 * @returns the document change.
 */
export function withMode(authMode: AuthMode): DocumentChange {
  return (doc) => {
    if (doc === undefined) throw new AuthModeUnavailableError('connection not found');
    const part = authMode === 'api_key' ? doc.apiKey : doc.subscription;
    if (part === undefined) throw new AuthModeUnavailableError('credential for mode not stored');
    return { ...doc, authMode };
  };
}

/**
 * A change that marks the subscription needs_reauth only while it still holds `accessToken`;
 * a newer sign-in, a missing subscription or a missing document is left as read.
 * @param accessToken - the access token the provider rejected.
 * @returns the document change.
 */
export function markReauth(accessToken: string): DocumentChange {
  return (doc) => {
    const sub = doc?.subscription;
    if (doc === undefined || sub?.accessToken !== accessToken) return undefined;
    return { ...doc, subscription: { ...sub, status: 'needs_reauth' } };
  };
}
