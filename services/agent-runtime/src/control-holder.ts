import { ControlLock } from '@magnet/guard-proto';
import type { RuntimeActivities } from '@magnet/runtime-contracts';
import type { CapLogger } from './agent-message-dropped.js';
import type { ComputerSettingsClient } from './context-environment.js';

/** Upper bound on the control lock read, so a slow computer-runtime cannot stall the wait. */
export const CONTROL_READ_TIMEOUT_MS = 5000;

type ReadControlHolder = Required<RuntimeActivities>['readControlHolder'];
/** What readControlHolder answers. */
export type ControlHolderResult = Awaited<ReturnType<ReadControlHolder>>;

/** What the activity reads the lock with. */
export interface ControlHolderDeps {
  /** computer-runtime client; unset when COMPUTER_URL is not configured. */
  computerRuntime?: ComputerSettingsClient;
  logger?: CapLogger;
}

/** The holder a lock state means: the user while held or handing off, else the agent. */
function holderOf(lock: number): ControlHolderResult {
  if (lock === Number(ControlLock.USER) || lock === Number(ControlLock.HANDOFF_PENDING)) {
    return { holder: 'user' };
  }
  if (lock === Number(ControlLock.AGENT) || lock === Number(ControlLock.REQUESTED)) {
    return { holder: 'agent' };
  }
  return { holder: 'unknown', clientAbsent: false };
}

/**
 * The readControlHolder activity: GetControl on computer-runtime. Never throws: no client is
 * 'unknown' with `clientAbsent`; a failed call is logged and 'unknown' without it.
 * @param deps - optional computer-runtime client and logger.
 * @returns the activity implementation.
 */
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
