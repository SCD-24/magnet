import type { ComputerPackages, SharedComputerStatus } from '@magnet/api-contract';
import type { SharedComputerApi } from '../computerApi';

/** Two agents on the shared computer, as `GET /v1/computer` names them. */
export const ATLAS = { id: 'A1', handle: 'atlas', name: 'Atlas' };
export const NOVA = { id: 'A2', handle: 'nova', name: 'Nova' };

/**
 * A running shared computer with two agents, as `GET /v1/computer` sends it.
 * @param over - fields to change.
 * @returns a complete status body.
 */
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

/** The status body when the user has no shared computer yet. */
export const NOT_CREATED: SharedComputerStatus = {
  exists: false,
  vm_id: '',
  state: 'UNSPECIFIED',
  version: 0,
  agents: [],
  programs_running: false,
  root_agents: [],
};

/** One approved package and no offer, as `GET /v1/computer/packages` sends it. */
export const PACKAGES: ComputerPackages = {
  approved: [{ name: 'jq', approvedAt: '2026-01-01T00:00:00Z' }],
  offer: null,
  shared: true,
  autoReinstall: true,
};

/**
 * A user-level computer client whose methods are jest mocks.
 * @param status - what getSharedComputer resolves with.
 * @param packages - what listPackages resolves with.
 * @returns the client.
 */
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
