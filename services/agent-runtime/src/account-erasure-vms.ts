import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { VmState } from '@magnet/guard-proto';
import type { Computer } from '@magnet/guard-proto';
import { alertsOf, guardErrorCode } from './guard-error.js';
import type { RoutingDeps } from './routing.js';

export type ErasureComputerClient = Pick<Client<typeof Computer>, 'getStatus' | 'sleep'>;

export const VM_STATUS_TIMEOUT_MS = 5_000;
export const VM_SLEEP_TIMEOUT_MS = 60_000;

const SELECT_AGENTS = 'SELECT id::text AS id FROM registry.agent WHERE owner_id = $1 ORDER BY id';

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

export const ERASURE_VM_PAUSE_FAILED_ALERT = 'account_erasure.vm_pause_failed';

export interface SleepResult {
  paused: number;
  failed: number;
}

class VmStartingError extends Error {
  constructor() {
    super('vm still starting');
  }
}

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

function failureCode(error: unknown): string {
  return error instanceof VmStartingError ? 'vm_starting' : guardErrorCode(error);
}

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
