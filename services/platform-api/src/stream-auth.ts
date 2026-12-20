import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import type { RawData } from 'ws';
import { currentAccountCap } from './account-cap.js';
import { parseAfter } from './stream-alive.js';

export interface AuthFrame {
  token: string;
  after: string | undefined;
}

export function parseAuthFrame(data: RawData): AuthFrame | undefined {
  try {
    const f = JSON.parse(String(data)) as { type?: unknown; token?: unknown; after?: unknown };
    if (f.type !== 'auth' || typeof f.token !== 'string') return undefined;
    return { token: f.token, after: parseAfter(f.after) };
  } catch {
    return undefined;
  }
}

export interface TokenIdentity {
  issuer: string;
  subject: string;
  preferredUsername: string;
  email?: string | undefined;
  emailVerified: boolean;
  name?: string | undefined;
}

export async function ensureUserRequest(
  dir: Client<typeof UserDirectory>,
  id: TokenIdentity,
): ReturnType<Client<typeof UserDirectory>['ensureUser']> {
  return dir.ensureUser({
    issuer: id.issuer,
    subject: id.subject,
    preferredUsername: id.preferredUsername,
    email: id.email ?? '',
    emailVerified: id.emailVerified,
    name: id.name ?? '',
    cap: await currentAccountCap(),
  });
}
