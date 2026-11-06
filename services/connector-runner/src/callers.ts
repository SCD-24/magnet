import { spiffeId } from '@magnet/service-kit';

/** guard.v1.Executor.Execute: policy-guard is the only caller. */
export const EXECUTOR_CALLERS = [spiffeId('policy-guard')] as const;
