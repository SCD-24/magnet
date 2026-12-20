export type AccountGateCode =
  'account_pending' | 'account_rejected' | 'account_suspended' | 'account_erasure_pending';

export class AccountGateError extends Error {
  constructor(public readonly code: AccountGateCode) {
    super(code.replace(/_/g, ' '));
    this.name = 'AccountGateError';
  }
}

export function assertAccountApproved(status: string): void {
  if (status === 'approved') return;
  if (status === 'suspended') throw new AccountGateError('account_suspended');
  if (status === 'rejected') throw new AccountGateError('account_rejected');
  if (status === 'erasure_pending') throw new AccountGateError('account_erasure_pending');
  throw new AccountGateError('account_pending');
}
