import type { Credential } from './vault.js';

export type AuthMode = 'api_key' | 'subscription';
export type ApiKeyCredential = Extract<Credential, { kind: 'api_key' }>;
export type SubscriptionCredential = Extract<Credential, { kind: 'subscription' }>;

export interface ConnectionDocument {
  apiKey?: ApiKeyCredential;
  subscription?: SubscriptionCredential;
  authMode: AuthMode;
}

type Data = Record<string, unknown>;

const isData = (v: unknown): v is Data => typeof v === 'object' && v !== null;

function asApiKey(v: unknown): ApiKeyCredential | undefined {
  if (!isData(v) || v.kind !== 'api_key') return undefined;
  return typeof v.apiKey === 'string' && v.apiKey !== '' ? (v as ApiKeyCredential) : undefined;
}

function asSubscription(v: unknown): SubscriptionCredential | undefined {
  if (!isData(v) || v.kind !== 'subscription') return undefined;
  return typeof v.accessToken === 'string' ? (v as SubscriptionCredential) : undefined;
}

const isAuthMode = (v: unknown): v is AuthMode => v === 'api_key' || v === 'subscription';

export function mergePart(
  doc: ConnectionDocument | undefined,
  cred: Credential,
): ConnectionDocument {
  const authMode = doc?.authMode ?? cred.kind;
  if (cred.kind === 'api_key') return { ...doc, authMode, apiKey: cred };
  return { ...doc, authMode, subscription: cred };
}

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

export function activeCredential(doc: ConnectionDocument | undefined): Credential | undefined {
  if (doc === undefined) return undefined;
  if (doc.authMode === 'api_key') return doc.apiKey ?? doc.subscription;
  return doc.subscription ?? doc.apiKey;
}
