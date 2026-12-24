import { spiffeId } from '@magnet/service-kit';

export const PLATFORM = [spiffeId('platform-api')] as const;

export const MODEL_GATEWAY_CALLERS = {
  generate: [spiffeId('agent-worker')],
  listModels: PLATFORM,
  resolveModel: PLATFORM,
  judge: [spiffeId('policy-guard')],
  hasCredentials: [spiffeId('agent-runtime')],
  setAuthMode: PLATFORM,
  userSecrets: PLATFORM,
  routeModel: [spiffeId('agent-runtime')],
  listDecisionModels: PLATFORM,
  listEmbeddingModels: PLATFORM,
  embed: [spiffeId('memory-engine')],
} as const satisfies Record<string, readonly string[]>;
