import { spiffeId } from '@magnet/service-kit';

/** platform-api is the only caller of the user-facing ModelGateway and ProviderConnections RPCs. */
export const PLATFORM = [spiffeId('platform-api')] as const;

/** Allowed caller SPIFFE IDs per ModelGateway RPC (documented in the README). */
export const MODEL_GATEWAY_CALLERS = {
  generate: [spiffeId('agent-worker')],
  listModels: PLATFORM,
  resolveModel: PLATFORM,
  /** guard.v1.IntentJudge.Judge: policy-guard is the only caller. */
  judge: [spiffeId('policy-guard')],
} as const satisfies Record<string, readonly string[]>;
