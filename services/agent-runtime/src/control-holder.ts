import { ControlLock } from '@magnet/guard-proto';
import type { RuntimeActivities } from '@magnet/runtime-contracts';
import type { CapLogger } from './agent-message-dropped.js';
import type { ComputerSettingsClient } from './context-environment.js';

export const CONTROL_READ_TIMEOUT_MS = 5000;

type ReadControlHolder = Required<RuntimeActivities>['readControlHolder'];
export type ControlHolderResult = Awaited<ReturnType<ReadControlHolder>>;

export interface ControlHolderDeps {
  computerRuntime?: ComputerSettingsClient;
  logger?: CapLogger;
}

function holderOf(lock: number): ControlHolderResult {
  if (lock === Number(ControlLock.USER) || lock === Number(ControlLock.HANDOFF_PENDING)) {
    return { holder: 'user' };
  }
  if (lock === Number(ControlLock.AGENT) || lock === Number(ControlLock.REQUESTED)) {
    return { holder: 'agent' };
  }
  return { holder: 'unknown', clientAbsent: false };
}

export function readControlHolderActivity(deps: ControlHolderDeps): ReadControlHolder {
  return async ({ userId, agentId }) => {
    const getControl = deps.computerRuntime?.getControl?.bind(deps.computerRuntime);
    if (getControl === undefined) return { holder: 'unknown', clientAbsent: true };
    try {
      const res = await getControl({ userId, agentId }, { timeoutMs: CONTROL_READ_TIMEOUT_MS });
      return holderOf(res.lock);
    } catch (err) {
      deps.logger?.warn(
        {
          event: 'computer.control_unreadable',
          agentId,
          error: err instanceof Error ? err.message : String(err),
        },
        'computer control lock unreadable; the control wait treats it as still held',
      );
      return { holder: 'unknown', clientAbsent: false };
    }
  };
}
