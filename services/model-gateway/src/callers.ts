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
  /** platform.v1.ProviderConnections.HasCredentials: agent-runtime only (presence of credential handles). */
  hasCredentials: [spiffeId('agent-runtime')],
  /** platform.v1.ProviderConnections.SetAuthMode: platform-api only. */
  setAuthMode: PLATFORM,
  /** platform.v1.UserSecrets.PutSecret and DeleteSecret: platform-api only. */
  userSecrets: PLATFORM,
  /** RouteModel: agent-runtime only (routes a spawned agent's model). */
  routeModel: [spiffeId('agent-runtime')],
  /** ListDecisionModels: platform-api only. */
  listDecisionModels: PLATFORM,
  /** platform.v1.Embeddings.Embed: memory-engine only. */
  embed: [spiffeId('memory-engine')],
} as const satisfies Record<string, readonly string[]>;
