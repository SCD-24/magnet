/*
 * Manifest keys the core-flow harness (#261) leaves out of a real service's env because they need
 * a peer the in-process stack does not run.
 *
 * Never imported by production code (excluded from the build).
 */
import { S3_KEYS } from './core-flow-e2e-store-harness.js';

/**
 * Manifest keys that point agent-runtime at a real policy-guard over mTLS (dev:all / Compose, #309).
 * The in-process core flow runs no policy-guard and no dev certificates, so the harness leaves
 * them out: the runtime starts with agent messaging disabled, exactly as without them.
 */
export const GUARD_WIRING_KEYS: readonly string[] = [
  'GUARD_URL',
  'RUNTIME_TLS_CERT',
  'RUNTIME_TLS_KEY',
  'RUNTIME_TLS_CA',
  // The tool catalogue (tool-mcp-registry over the same mTLS, #335) is not run in-process either:
  // the runtime starts with the catalogue disabled, as without the key.
  'TOOL_REGISTRY_URL',
  // Channel notification delivery needs channel-gateway, not run in-process: delivery stays disabled.
  'CHANNEL_GATEWAY_NOTIFY_URL',
  'REGISTRY_MTLS_URL',
  'WEB_APP_URL',
];

/**
 * Manifest keys that point agent-runtime and agent-worker at computer-runtime over mTLS. The
 * in-process core flow runs no computer-runtime and no dev certificates, so the harness leaves
 * them out for both services: computer tools are not offered, exactly as without them.
 */
export const COMPUTER_WIRING_KEYS: readonly string[] = [
  'COMPUTER_URL',
  'COMPUTER_TLS_CERT',
  'COMPUTER_TLS_KEY',
  'COMPUTER_TLS_CA',
];

/** agent-worker's platform-api routine-actions mTLS keys: no such listener in-process, left out. */
export const ROUTINES_WIRING_KEYS: readonly string[] = COMPUTER_WIRING_KEYS.map((key) =>
  key.replace('COMPUTER', 'ROUTINES_API'),
);

/**
 * agent-worker's mTLS client trios for model-gateway and memory-engine (Compose serves both over
 * https). The in-process listeners are plaintext and the harness env points at them over http://,
 * where a TLS trio is invalid, so the trios are left out.
 */
export const WORKER_PEER_TLS_KEYS: readonly string[] = [
  'MODEL_GATEWAY_TLS_CERT',
  'MODEL_GATEWAY_TLS_KEY',
  'MODEL_GATEWAY_TLS_CA',
  'MEMORY_ENGINE_TLS_CERT',
  'MEMORY_ENGINE_TLS_KEY',
  'MEMORY_ENGINE_TLS_CA',
];

/** Whether the harness leaves `key` out of `service`'s env (it needs a service not run in-process). */
export function isWiredOut(service: string, key: string): boolean {
  return (
    [...COMPUTER_WIRING_KEYS, ...S3_KEYS].includes(key) ||
    (service === 'agent-runtime' && GUARD_WIRING_KEYS.includes(key)) ||
    (service === 'agent-worker' && [...ROUTINES_WIRING_KEYS, ...WORKER_PEER_TLS_KEYS].includes(key))
  );
}
