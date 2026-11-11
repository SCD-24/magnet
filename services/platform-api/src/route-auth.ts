import type { IncomingMessage } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { isSystemUserId } from '@magnet/db';
import { AuthError, isAdminEmail } from '@magnet/service-kit';
import type { UserDirectory } from '@magnet/guard-proto';
import { assertAccountApproved } from './account-gate.js';
import type { Verifier } from './routes.js';

/** The authenticated caller of a request. */
export interface Caller {
  userId: string;
  username: string;
  defaultAgentId: string;
  acr?: string | undefined;
  /** Token `email` claim; trusted only together with `emailVerified`. */
  email?: string | undefined;
  emailVerified: boolean;
}

/** The dependencies {@link authenticate} needs. */
export interface AuthDeps {
  verifier: Verifier;
  userDirectory: Client<typeof UserDirectory>;
}

/**
 * Verify the bearer token, ensure the user exists, and gate on account approval.
 * @param deps - verifier and user directory.
 * @param req - request.
 */
export async function authenticate(deps: AuthDeps, req: IncomingMessage): Promise<Caller> {
  const id = await deps.verifier.verify(req.headers.authorization);
  const user = await deps.userDirectory.ensureUser({
    issuer: id.issuer,
    subject: id.subject,
    preferredUsername: id.preferredUsername,
    email: id.email ?? '',
    emailVerified: id.emailVerified,
    name: id.name ?? '',
  });
  assertAccountApproved(user.status, isAdminEmail(id.email, id.emailVerified));
  const { userId, username, defaultAgentId } = user;
  if (isSystemUserId(userId)) throw new AuthError('invalid', 'system user id');
  return {
    ...{ userId, username, defaultAgentId, acr: id.acr },
    email: id.email,
    emailVerified: id.emailVerified,
  };
}
