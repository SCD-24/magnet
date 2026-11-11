/** Error code of a caller whose account is not approved. */
export type AccountGateCode = 'account_pending' | 'account_rejected';

/** Thrown when the registry reports the caller's account as pending or rejected. */
export class AccountGateError extends Error {
  constructor(public readonly code: AccountGateCode) {
    super(code.replace(/_/g, ' '));
    this.name = 'AccountGateError';
  }
}

/**
 * Refuse callers whose account is not approved.
 * An admin (verified email in MAGNET_ADMIN_EMAILS, see `isAdminEmail`) passes whatever the
 * stored status is; pass `isAdminEmail(email, verified)` as `admin`.
 * @param status - EnsureUser status (pending, approved or rejected).
 * @param admin - whether the caller is an env-listed admin.
 * @throws AccountGateError for `pending`, `rejected` and anything unknown.
 */
export function assertAccountApproved(status: string, admin = false): void {
  if (admin || status === 'approved') return;
  if (status === 'rejected') throw new AccountGateError('account_rejected');
  throw new AccountGateError('account_pending');
}
