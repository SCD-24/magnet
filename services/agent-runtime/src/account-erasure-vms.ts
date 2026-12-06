import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { VmState } from '@magnet/guard-proto';
import type { Computer } from '@magnet/guard-proto';
import { alertsOf, guardErrorCode } from './guard-error.js';
import type { RoutingDeps } from './routing.js';

/** The slice of the computer-runtime client the VM stop needs. */
export type ErasureComputerClient = Pick<Client<typeof Computer>, 'getStatus' | 'sleep'>;

/** Upper bound on GetStatus: a slow computer-runtime must not stall the drain for long. */
export const VM_STATUS_TIMEOUT_MS = 5_000;
/** Upper bound on Sleep: it syncs the guest's filesystems before the pause. */
export const VM_SLEEP_TIMEOUT_MS = 60_000;

/** The user's agents: each one names the VM (shared or its own) that hosts its desktop. */
const SELECT_AGENTS = 'SELECT id::text AS id FROM registry.agent WHERE owner_id = $1 ORDER BY id';

/** The agent's VM state; undefined when it has no VM (NotFound). */
async function vmState(
  computer: ErasureComputerClient,
  ids: { userId: string; agentId: string },
): Promise<VmState | undefined> {
  try {
    return (await computer.getStatus(ids, { timeoutMs: VM_STATUS_TIMEOUT_MS })).state;
  } catch (error) {
    if (ConnectError.from(error).code === Code.NotFound) return undefined;
    throw error;
  }
}

/** Alert raised when a user's VM could not be paused for an account under erasure. */
export const ERASURE_VM_PAUSE_FAILED_ALERT = 'account_erasure.vm_pause_failed';

/** What one pass over the user's VMs did. */
export interface SleepResult {
  /** VMs this call paused. */
  paused: number;
  /** Agents whose VM could not be paused (each raised an alert). */
  failed: number;
}

/** A VM that is still booting cannot be paused yet. */
class VmStartingError extends Error {
  constructor() {
    super('vm still starting');
  }
}

/**
 * Put one agent's VM to sleep when it is running: the same RUNNING to PAUSED step the idle loop
 * takes, never a delete. Idempotent: no VM, a VM that is not running (paused, hibernated, archived,
 * failed) and a VM that left RUNNING meanwhile are left alone. A VM still starting throws, and so
 * does every other failure; the caller decides what a failure costs.
 * @returns whether this call paused a VM.
 */
async function sleepVm(
  computer: ErasureComputerClient,
  userId: string,
  agentId: string,
): Promise<boolean> {
  const state = await vmState(computer, { userId, agentId });
  if (state === VmState.STARTING) throw new VmStartingError();
  if (state !== VmState.RUNNING) return false;
  try {
    await computer.sleep({ userId, agentId }, { timeoutMs: VM_SLEEP_TIMEOUT_MS });
    return true;
  } catch (error) {
    if (ConnectError.from(error).code === Code.FailedPrecondition) return false;
    throw error;
  }
}

/** The short reason an alert carries: the Connect code name, or `vm_starting`. Never the message. */
function failureCode(error: unknown): string {
  return error instanceof VmStartingError ? 'vm_starting' : guardErrorCode(error);
}

/**
 * Pause every running VM the user's agents are placed on (a shared VM is paused once: the next
 * agent on it finds it already paused). Agents are read under the user, so no other user's agent
 * is asked about. Nothing is deleted. With no computer-runtime client wired it does nothing.
 *
 * A VM that cannot be paused (still starting, computer-runtime down or slow) must not hold the
 * event cursor: the subscriber retries a failing event forever, so one stuck VM would hold back
 * every later erasure request of every user. The failure is logged and alerted, the other agents'
 * VMs are still tried, and the call returns. The next task or the idle loop pauses what was missed.
 * A database error reading the agents still throws (retried like any database error).
 * @returns the counts, or undefined when no client is wired.
 */
export async function sleepAgentVms(
  deps: Pick<RoutingDeps, 'pool' | 'logger' | 'alerts'>,
  computer: ErasureComputerClient | undefined,
  userId: string,
): Promise<SleepResult | undefined> {
  if (computer === undefined) return undefined;
  const agents = await withUserContext(deps.pool, userId, (c) =>
    c.query<{ id: string }>(SELECT_AGENTS, [userId]),
  );
  const result: SleepResult = { paused: 0, failed: 0 };
  for (const { id } of agents.rows) {
    try {
      if (await sleepVm(computer, userId, id)) result.paused += 1;
    } catch (error) {
      result.failed += 1;
      alertsOf(deps).record(ERASURE_VM_PAUSE_FAILED_ALERT, {
        ...{ userId, agentId: id, code: failureCode(error) },
      });
    }
  }
  return result;
}
