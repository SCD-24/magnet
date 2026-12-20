import type { ComputerPackages, SharedComputerStatus } from '@magnet/api-contract';
import type { SharedComputerApi } from '../computerApi';

export const ATLAS = { id: 'A1', handle: 'atlas', name: 'Atlas' };
export const NOVA = { id: 'A2', handle: 'nova', name: 'Nova' };

export function statusFixture(over: Partial<SharedComputerStatus> = {}): SharedComputerStatus {
  return {
    exists: true,
    vm_id: 'vm-shared',
    state: 'RUNNING',
    version: 4,
    agents: [ATLAS, NOVA],
    programs_running: false,
    root_agents: [],
    ...over,
  };
}

export const NOT_CREATED: SharedComputerStatus = {
  exists: false,
  vm_id: '',
  state: 'UNSPECIFIED',
  version: 0,
  agents: [],
  programs_running: false,
  root_agents: [],
};

export const PACKAGES: ComputerPackages = {
  approved: [{ name: 'jq', approvedAt: '2026-01-01T00:00:00Z' }],
  offer: null,
  shared: true,
  autoReinstall: true,
};

export function makeShared(status = statusFixture(), packages = PACKAGES) {
  return {
    getSharedComputer: jest.fn().mockResolvedValue(status),
    restartComputer: jest
      .fn()
      .mockResolvedValue({ vm_id: 'vm-shared', state: 'STARTING', version: 5 }),
    listPackages: jest.fn().mockResolvedValue(packages),
    answerOffer: jest.fn().mockResolvedValue({ status: 'installing' }),
    forgetPackage: jest.fn().mockResolvedValue(undefined),
    setPackageSettings: jest.fn(async (autoReinstall: boolean) => ({ autoReinstall })),
  } satisfies Record<keyof SharedComputerApi, jest.Mock>;
}
