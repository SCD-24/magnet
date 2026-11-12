import type { Credential } from './vault.js';

/** Which stored credential a connection uses. */
export type AuthMode = 'api_key' | 'subscription';
/** A stored API key credential. */
export type ApiKeyCredential = Extract<Credential, { kind: 'api_key' }>;
/** A stored subscription (OAuth) credential. */
export type SubscriptionCredential = Extract<Credential, { kind: 'subscription' }>;

/** The document stored at `users/<uid>/llm/<provider>`: an optional part per kind plus the mode. */
export interface ConnectionDocument {
  apiKey?: ApiKeyCredential;
  subscription?: SubscriptionCredential;
  authMode: AuthMode;
}

type Data = Record<string, unknown>;

const isData = (v: unknown): v is Data => typeof v === 'object' && v !== null;

/** The value as an API key credential, or undefined when it is not one. */
function asApiKey(v: unknown): ApiKeyCredential | undefined {
  if (!isData(v) || v.kind !== 'api_key') return undefined;
  return typeof v.apiKey === 'string' && v.apiKey !== '' ? (v as ApiKeyCredential) : undefined;
}

/** The value as a subscription credential, or undefined when it is not one. */
function asSubscription(v: unknown): SubscriptionCredential | undefined {
  if (!isData(v) || v.kind !== 'subscription') return undefined;
  return typeof v.accessToken === 'string' ? (v as SubscriptionCredential) : undefined;
}

const isAuthMode = (v: unknown): v is AuthMode => v === 'api_key' || v === 'subscription';

/**
 * Merge one credential into a document, replacing only the part of the credential's kind.
 * A new document takes its mode from that credential; an existing document keeps its mode.
 * @param doc - the stored document, if any.
 * @param cred - the credential to store.
 * @returns the merged document.
 */
export function mergePart(
  doc: ConnectionDocument | undefined,
  cred: Credential,
): ConnectionDocument {
  const authMode = doc?.authMode ?? cred.kind;
  if (cred.kind === 'api_key') return { ...doc, authMode, apiKey: cred };
  return { ...doc, authMode, subscription: cred };
}

/**
 * Read stored Vault data as a document. An old single-credential record (a bare credential)
 * reads as that part alone, in that credential's mode.
 * @param data - the KV v2 secret data, if any.
 * @returns the document, or undefined when no valid credential is stored.
 */
export function toDocument(data: Data | undefined): ConnectionDocument | undefined {
  if (data === undefined) return undefined;
  const legacy = asApiKey(data) ?? asSubscription(data);
  if (legacy !== undefined) return mergePart(undefined, legacy);
  const apiKey = asApiKey(data.apiKey);
  const subscription = asSubscription(data.subscription);
  if (apiKey === undefined && subscription === undefined) return undefined;
  const fallback: AuthMode = apiKey === undefined ? 'subscription' : 'api_key';
  const authMode = isAuthMode(data.authMode) ? data.authMode : fallback;
  return { ...(apiKey && { apiKey }), ...(subscription && { subscription }), authMode };
}

/**
 * The one credential a single-credential reader uses: the part matching `authMode`, else the
 * other part. Stopgap until the choice moves into `usableCredential` (task mg-4).
 * @param doc - the stored document, if any.
 * @returns the credential, or undefined when none is stored.
 */
export function activeCredential(doc: ConnectionDocument | undefined): Credential | undefined {
  if (doc === undefined) return undefined;
  if (doc.authMode === 'api_key') return doc.apiKey ?? doc.subscription;
  return doc.subscription ?? doc.apiKey;
}
