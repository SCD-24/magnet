/** Error code of a caller whose account is not approved. */
export type AccountGateCode = 'account_pending' | 'account_rejected' | 'account_suspended';

/** Thrown when the registry reports the caller's account as pending, rejected or suspended. */
export class AccountGateError extends Error {
  constructor(public readonly code: AccountGateCode) {
    super(code.replace(/_/g, ' '));
    this.name = 'AccountGateError';
  }
}

/**
 * Refuse callers whose account is not approved, administrators included: no status is bypassed.
 * An administrator still reaches the License page because the account cap always keeps the oldest
 * listed administrator (registry.apply_account_cap, 0250 and 0251).
 * @param status - EnsureUser status (pending, approved, rejected or suspended).
 * @throws AccountGateError for `suspended`, `rejected`, `pending` and anything unknown.
 */
export function assertAccountApproved(status: string): void {
  if (status === 'approved') return;
  if (status === 'suspended') throw new AccountGateError('account_suspended');
  if (status === 'rejected') throw new AccountGateError('account_rejected');
  throw new AccountGateError('account_pending');
}
