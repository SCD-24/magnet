import { AGENT_WORKER_QUEUE } from '@magnet/runtime-contracts';
import type { LogCapture } from '../platform-api/model-e2e-guard-harness.js';
import type { Config as WorkerConfig } from '../../../../services/agent-worker/src/config.js';

async function healthz(port: number): Promise<{ status: number; body: string }> {
  const res = await fetch(`http://127.0.0.1:${String(port)}/healthz`);
  return { status: res.status, body: await res.text() };
}

export async function preflightRuntime(port: number, logs: LogCapture): Promise<void> {
  const disabled = logs.lines().find((line) => line['event'] === 'runtime.disabled');
  if (disabled !== undefined) {
    const missing = JSON.stringify(disabled['missing']);
    throw new Error(
      `agent-runtime preflight: runtime.disabled, ${missing} unset; chat gets no reply`,
    );
  }
  const { status, body } = await healthz(port);
  if (status !== 200)
    throw new Error(`agent-runtime preflight: /healthz answered ${String(status)} ${body}`);
  if (!logs.lines().some((line) => line['event'] === 'runtime.started')) {
    throw new Error('agent-runtime preflight: runtime.started was never logged');
  }
}

export async function preflightWorker(port: number, config: WorkerConfig): Promise<void> {
  const missing = (['DATABASE_URL', 'MODEL_GATEWAY_URL'] as const).filter(
    (key) => config[key] === undefined,
  );
  if (missing.length > 0) {
    throw new Error(
      `agent-worker preflight: ${missing.join(', ')} unset; health-only (503), no poller on ${AGENT_WORKER_QUEUE}`,
    );
  }
  const { status, body } = await healthz(port);
  if (status !== 200)
    throw new Error(`agent-worker preflight: /healthz answered ${String(status)} ${body}`);
}
