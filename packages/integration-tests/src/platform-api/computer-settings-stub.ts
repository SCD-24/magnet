/** Shapes shared by the computer settings harness and its recording Computer Runtime stub. */

import type { Verifier } from '../../../../services/platform-api/src/routes.js';
import { stubVerifier } from '../../../../services/platform-api/src/test-helpers.js';

/** The Computer RPCs the stub implements (and can be told to fail). */
export type ComputerRpc =
  | 'getComputerSettings'
  | 'updateComputerSettings'
  | 'restartToApply'
  | 'ensureRunning'
  | 'getStatus'
  | 'getControl'
  | 'openStream'
  | 'getSharedComputer';

export interface Settings {
  isolated: boolean;
  sharedEnabled: boolean;
  rootEnabled?: boolean | undefined;
  version: number;
  vcpus?: number | undefined;
  memMib?: number | undefined;
  workspaceGib?: number | undefined;
}

/** What the runtime reports besides the stored row (the real one reads its config and the VM). */
export const STUB_LIMITS = {
  defaultVcpus: 2,
  defaultMemMib: 2048,
  defaultWorkspaceGib: 10,
  maxVcpus: 8,
  maxMemMib: 16_384,
  maxWorkspaceGib: 100,
  programsRunning: false,
  agentsOnVm: 1,
};

/** Message fields a caller may send, per RPC; anything else would be a placement choice. */
const IDS = ['userId', 'agentId'];
export const ALLOWED: Record<ComputerRpc, string[]> = {
  getComputerSettings: IDS,
  updateComputerSettings: [
    ...[...IDS, 'isolated', 'sharedEnabled', 'expectedVersion'],
    ...['vcpus', 'memMib', 'workspaceGib', 'rootEnabled'],
  ],
  restartToApply: [...IDS, 'confirmStopPrograms', 'freshSystemDisk'],
  ensureRunning: IDS,
  getStatus: IDS,
  getControl: IDS,
  openStream: [...IDS, 'data'],
  getSharedComputer: ['userId'],
};

/** Token suffix that makes {@link stepUpVerifier} add a step-up: `good-u~stepup~<auth_time>`. */
export const STEP_UP_SUFFIX = '~stepup~';

/**
 * The stub verifier, plus `acr: 'stepup'` and the given `auth_time` for a token carrying
 * {@link STEP_UP_SUFFIX}. A plain `good-<name>` token has neither claim.
 */
export const stepUpVerifier: Verifier = {
  async verify(input) {
    const [token = '', authTime] = (input ?? '').split(STEP_UP_SUFFIX);
    const id = await stubVerifier.verify(token);
    return authTime === undefined ? id : { ...id, acr: 'stepup', authTime: Number(authTime) };
  },
};

/** The message without protobuf bookkeeping, as a plain record. */
export function plain(msg: object): Record<string, unknown> {
  const out: Record<string, unknown> = { ...msg };
  delete out['$typeName'];
  delete out['$unknown'];
  return out;
}
