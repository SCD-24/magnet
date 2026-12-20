import type { Verifier } from '../../../../services/platform-api/src/routes.js';
import { stubVerifier } from '../../../../services/platform-api/src/test-helpers.js';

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

export const STEP_UP_SUFFIX = '~stepup~';

export const stepUpVerifier: Verifier = {
  async verify(input) {
    const [token = '', authTime] = (input ?? '').split(STEP_UP_SUFFIX);
    const id = await stubVerifier.verify(token);
    return authTime === undefined ? id : { ...id, acr: 'stepup', authTime: Number(authTime) };
  },
};

export function plain(msg: object): Record<string, unknown> {
  const out: Record<string, unknown> = { ...msg };
  delete out['$typeName'];
  delete out['$unknown'];
  return out;
}
