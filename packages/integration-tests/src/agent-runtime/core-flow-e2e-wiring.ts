import { S3_KEYS } from './core-flow-e2e-store-harness.js';

export const GUARD_WIRING_KEYS: readonly string[] = [
  'GUARD_URL',
  'RUNTIME_TLS_CERT',
  'RUNTIME_TLS_KEY',
  'RUNTIME_TLS_CA',
  'TOOL_REGISTRY_URL',
  'CHANNEL_GATEWAY_NOTIFY_URL',
  'REGISTRY_MTLS_URL',
  'WEB_APP_URL',
];

export const COMPUTER_WIRING_KEYS: readonly string[] = [
  'COMPUTER_URL',
  'COMPUTER_TLS_CERT',
  'COMPUTER_TLS_KEY',
  'COMPUTER_TLS_CA',
];

export const ROUTINES_WIRING_KEYS: readonly string[] = COMPUTER_WIRING_KEYS.map((key) =>
  key.replace('COMPUTER', 'ROUTINES_API'),
);

export const WORKER_PEER_TLS_KEYS: readonly string[] = [
  'MODEL_GATEWAY_TLS_CERT',
  'MODEL_GATEWAY_TLS_KEY',
  'MODEL_GATEWAY_TLS_CA',
  'MEMORY_ENGINE_TLS_CERT',
  'MEMORY_ENGINE_TLS_KEY',
  'MEMORY_ENGINE_TLS_CA',
];

export function isWiredOut(service: string, key: string): boolean {
  return (
    [...COMPUTER_WIRING_KEYS, ...S3_KEYS].includes(key) ||
    (service === 'agent-runtime' && GUARD_WIRING_KEYS.includes(key)) ||
    (service === 'agent-worker' && [...ROUTINES_WIRING_KEYS, ...WORKER_PEER_TLS_KEYS].includes(key))
  );
}
