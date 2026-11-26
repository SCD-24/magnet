import type { IncomingMessage } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { isSystemUserId } from '@magnet/db';
import { AuthError, isAdminEmail } from '@magnet/service-kit';
import type { UserDirectory } from '@magnet/guard-proto';
import { assertAccountApproved } from './account-gate.js';
import type { Verifier } from './routes.js';
import { ensureUserRequest } from './stream-auth.js';
import { identityKey } from './user-cache.js';
import type { EnsuredUser, UserCache } from './user-cache.js';

/** The authenticated caller of a request. */
export interface Caller {
  userId: string;
  username: string;
  defaultAgentId: string;
  acr?: string | undefined;
  /** Token `auth_time` claim, epoch seconds: when the user last authenticated. */
  authTime?: number | undefined;
  /** Token `email` claim; trusted only together with `emailVerified`. */
  email?: string | undefined;
  emailVerified: boolean;
}

/** The dependencies {@link authenticate} needs. */
export interface AuthDeps {
  verifier: Verifier;
  userDirectory: Client<typeof UserDirectory>;
  /** EnsureUser cache; absent means every request calls EnsureUser. */
  userCache?: UserCache | undefined;
}

/**
 * Verify the bearer token, ensure the user exists, and gate on account approval. The token is
 * verified on every request; only the EnsureUser answer comes from `deps.userCache` when set.
 * @param deps - verifier and user directory.
 * @param req - request.
 */
export async function authenticate(deps: AuthDeps, req: IncomingMessage): Promise<Caller> {
  const id = await deps.verifier.verify(req.headers.authorization);
  const load = (): Promise<EnsuredUser> => ensureUserRequest(deps.userDirectory, id);
  const user = await (deps.userCache?.get(identityKey(id.issuer, id.subject), load) ?? load());
  assertAccountApproved(user.status, isAdminEmail(id.email, id.emailVerified));
  const { userId, username, defaultAgentId } = user;
  if (isSystemUserId(userId)) throw new AuthError('invalid', 'system user id');
  return {
    ...{ userId, username, defaultAgentId, acr: id.acr, authTime: id.authTime },
    email: id.email,
    emailVerified: id.emailVerified,
  };
}
