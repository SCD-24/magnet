import { ApiError } from './api';
import type { AccountPhase } from './useSession';

/** The session phases a 403 gate code from the API puts the app in. */
export type GatePhase = AccountPhase | 'erasure_pending';

const PHASE_OF_CODE: Partial<Record<string, GatePhase>> = {
  account_pending: 'pending',
  account_rejected: 'rejected',
  account_suspended: 'suspended',
  account_erasure_pending: 'erasure_pending',
};

/**
 * The status screen an API failure leads to.
 * @param error - the failure of the session load.
 * @returns the phase for an account gate code, undefined for any other failure.
 */
export function gatePhaseOf(error: unknown): GatePhase | undefined {
  return error instanceof ApiError ? PHASE_OF_CODE[error.code] : undefined;
}
