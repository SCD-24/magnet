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
  /** The registry says this user holds the local-mode first-admin claim (0327); false in a domain install. */
  firstAdmin?: boolean | undefined;
}

const MS_PER_SEC = 1000;

/**
 * Whether the caller holds a step-up at most 300 s old.
 * @param deps - route dependencies; `now` is the clock in epoch milliseconds (tests).
 * @param caller - the caller's `acr` and `auth_time` claims.
 */
export function freshStepUp(
  deps: { now?: (() => number) | undefined },
  caller: Pick<Caller, 'acr' | 'authTime'>,
): boolean {
  return hasFreshStepUp(caller, Math.floor((deps.now ?? Date.now)() / MS_PER_SEC));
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
 * An account with an open erasure request (`erasure_pending`) passes only on `GET` and `DELETE`
 * of the erasure route, so the user can still read and cancel it (#1430 E2 slice 2); the check
 * is the exact method and the exact path, and no other status gets an exception.
 * @param deps - verifier and user directory.
 * @param req - request.
 * @param path - the normalised request path the route table matched; omitted means no exception.
 */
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
