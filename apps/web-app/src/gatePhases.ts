import { ApiError } from './api';
import type { AccountPhase } from './useSession';

export type GatePhase = AccountPhase | 'erasure_pending';

const PHASE_OF_CODE: Partial<Record<string, GatePhase>> = {
  account_pending: 'pending',
  account_rejected: 'rejected',
  account_suspended: 'suspended',
  account_erasure_pending: 'erasure_pending',
};

export function gatePhaseOf(error: unknown): GatePhase | undefined {
  return error instanceof ApiError ? PHASE_OF_CODE[error.code] : undefined;
}
