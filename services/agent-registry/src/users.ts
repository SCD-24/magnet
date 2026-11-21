import type { ConnectRouter } from '@connectrpc/connect';
import { UserDirectory } from '@magnet/guard-proto';
import { parseAdminEmails } from '@magnet/service-kit';
import type pg from 'pg';
import {
  isAdminActor,
  makeDecideAccount,
  makeEnsureUser,
  makeGetAccountStatus,
  makeListPendingAccounts,
  makeResolveUser,
  sanitizeUsername,
} from './users-accounts.js';
import { makeListAccountDecisions } from './users-decisions.js';

export { parseAdminEmails, isAdminActor, sanitizeUsername };

/**
 * Register the UserDirectory service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers.
 */
export function registerUsers(router: ConnectRouter, pool: pg.Pool): void {
  router.service(UserDirectory, {
    ensureUser: makeEnsureUser(pool),
    resolveUser: makeResolveUser(pool),
    getAccountStatus: makeGetAccountStatus(pool),
    listPendingAccounts: makeListPendingAccounts(pool),
    decideAccount: makeDecideAccount(pool),
    listAccountDecisions: makeListAccountDecisions(pool),
  });
}
