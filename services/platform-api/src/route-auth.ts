import type { IncomingMessage } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { isSystemUserId } from '@magnet/db';
import { AuthError } from '@magnet/service-kit';
import type { UserDirectory } from '@magnet/guard-proto';
import { isErasureGateRoute } from './account-erasure.js';
import { assertAccountApproved } from './account-gate.js';
import { hasFreshStepUp } from './channels.js';
import type { Verifier } from './routes.js';
import { ensureUserRequest } from './stream-auth.js';
import { identityKey } from './user-cache.js';
import type { EnsuredUser, UserCache } from './user-cache.js';

export interface Caller {
  userId: string;
  username: string;
  defaultAgentId: string;
  acr?: string | undefined;
  authTime?: number | undefined;
  email?: string | undefined;
  emailVerified: boolean;
  firstAdmin?: boolean | undefined;
}

const MS_PER_SEC = 1000;

export function freshStepUp(
  deps: { now?: (() => number) | undefined },
  caller: Pick<Caller, 'acr' | 'authTime'>,
): boolean {
  return hasFreshStepUp(caller, Math.floor((deps.now ?? Date.now)() / MS_PER_SEC));
}

export interface AuthDeps {
  verifier: Verifier;
  userDirectory: Client<typeof UserDirectory>;
  userCache?: UserCache | undefined;
}

export async function authenticate(
  deps: AuthDeps,
  req: IncomingMessage,
  path?: string,
): Promise<Caller> {
  const id = await deps.verifier.verify(req.headers.authorization);
  const load = (): Promise<EnsuredUser> => ensureUserRequest(deps.userDirectory, id);
  const user = await (deps.userCache?.get(identityKey(id.issuer, id.subject), load) ?? load());
  const erasureRoute = path !== undefined && isErasureGateRoute(req.method, path);
  if (!(user.status === 'erasure_pending' && erasureRoute)) assertAccountApproved(user.status);
  const { userId, username, defaultAgentId } = user;
  if (isSystemUserId(userId)) throw new AuthError('invalid', 'system user id');
  return {
    ...{ userId, username, defaultAgentId, acr: id.acr, authTime: id.authTime },
    email: id.email,
    emailVerified: id.emailVerified,
    firstAdmin: user.firstAdmin === true,
  };
}
