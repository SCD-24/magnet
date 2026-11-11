import { describe, expect, it } from 'vitest';
import {
  ApprovedPackage,
  COMPUTER_VIEW_TICKET_TTL_SECONDS,
  ComputerControlRequest,
  ComputerControlResponse,
  COMPUTER_VCPUS_LIMIT,
  ComputerSettings,
  PutComputerSettings,
  RestartComputer,
  RestartSharedComputer,
  SharedComputerStatus,
  ComputerStatus,
  ComputerStreamClose,
  ComputerViewState,
  ComputerViewTicket,
  ComputerPackages,
  PackageSettings,
  PutPackageSettings,
} from './computer.js';

describe('computer contract', () => {
  it('accepts every view state and rejects others', () => {
    for (const s of ['asleep', 'waking', 'agent', 'user', 'offline']) {
      expect(ComputerViewState.safeParse(s).success).toBe(true);
    }
    expect(ComputerViewState.safeParse('running').success).toBe(false);
  });

  it('parses a status', () => {
    const ok = { state: 'waking', eta_seconds: 12, lock_version: 0 };
    expect(ComputerStatus.parse(ok)).toEqual(ok);
    expect(ComputerStatus.safeParse({ ...ok, eta_seconds: -1 }).success).toBe(false);
    expect(ComputerStatus.safeParse({ ...ok, lock_version: 1.5 }).success).toBe(false);
    expect(ComputerStatus.safeParse({ state: 'agent' }).success).toBe(false);
  });

  it('parses a status with an own computer and rejects a bad one', () => {
    const base = { state: 'agent', eta_seconds: 0, lock_version: 1 };
    const own = { state: 'asleep', last_active_at: 1_700_000_000 };
    expect(ComputerStatus.parse({ ...base, own_computer: own }).own_computer).toEqual(own);
    expect(
      ComputerStatus.safeParse({ ...base, own_computer: { ...own, state: 'x' } }).success,
    ).toBe(false);
    expect(
      ComputerStatus.safeParse({ ...base, own_computer: { ...own, last_active_at: -1 } }).success,
    ).toBe(false);
  });

  it('parses a ticket that expires in 60 seconds', () => {
    expect(COMPUTER_VIEW_TICKET_TTL_SECONDS).toBe(60);
    expect(ComputerViewTicket.parse({ ticket: 't', expires_in: 60 }).expires_in).toBe(60);
    expect(ComputerViewTicket.safeParse({ ticket: 't', expires_in: 30 }).success).toBe(false);
    expect(ComputerViewTicket.safeParse({ ticket: '', expires_in: 60 }).success).toBe(false);
  });

  it('uses distinct close codes in the private range', () => {
    const codes = Object.values(ComputerStreamClose);
    expect(new Set(codes).size).toBe(codes.length);
    for (const c of codes) expect(c).toBeGreaterThanOrEqual(4000);
  });
});

describe('computer control contract', () => {
  it('parses a control request and rejects bad actions and versions', () => {
    const ok = { action: 'take_over', lock_version: 2 };
    expect(ComputerControlRequest.parse(ok)).toEqual(ok);
    expect(ComputerControlRequest.safeParse({ action: 'hand_back', lock_version: 0 }).success).toBe(
      true,
    );
    expect(ComputerControlRequest.safeParse({ ...ok, action: 'steal' }).success).toBe(false);
    expect(ComputerControlRequest.safeParse({ ...ok, lock_version: -1 }).success).toBe(false);
    expect(ComputerControlRequest.safeParse({ action: 'take_over' }).success).toBe(false);
  });

  it('parses a control response', () => {
    const ok = { lock: 'user', lock_version: 1, control_requested: false, expires_at: 0 };
    expect(ComputerControlResponse.parse(ok)).toEqual(ok);
    expect(ComputerControlResponse.safeParse({ ...ok, lock: 'requested' }).success).toBe(false);
  });

  it('lets a status say the agent asked for control', () => {
    const s = { state: 'agent', eta_seconds: 0, lock_version: 1, control_requested: true };
    expect(ComputerStatus.parse(s)).toEqual(s);
  });

  it('lets a status say no agent computer can run on this deployment', () => {
    const s = { state: 'offline', eta_seconds: 0, lock_version: 0, available: false };
    expect(ComputerStatus.parse(s)).toEqual(s);
  });

  it('accepts a size in a PUT body, null to clear it, and none to keep it', () => {
    const base = { isolated: true, shared_enabled: false, expected_version: 0 };
    expect(PutComputerSettings.safeParse(base).success).toBe(true);
    expect(PutComputerSettings.safeParse({ ...base, vcpus: null, mem_mib: 4096 }).success).toBe(
      true,
    );
    for (const bad of [{ vcpus: 0 }, { mem_mib: 1.5 }, { vcpus: COMPUTER_VCPUS_LIMIT + 1 }]) {
      expect(PutComputerSettings.safeParse({ ...base, ...bad }).success).toBe(false);
    }
    expect(PutComputerSettings.safeParse({ ...base, cores: 2 }).success).toBe(false);
  });

  it('requires a boolean root_enabled in the computer settings', () => {
    const ok = {
      isolated: false,
      shared_enabled: false,
      root_enabled: false,
      version: 0,
      vcpus: null,
      mem_mib: null,
      workspace_gib: null,
      default_vcpus: 2,
      default_mem_mib: 4096,
      default_workspace_gib: 20,
      max_vcpus: 8,
      max_mem_mib: 16384,
      max_workspace_gib: 100,
      booted_vcpus: null,
      booted_mem_mib: null,
      booted_workspace_gib: null,
      size_failure_reason: null,
      programs_running: false,
      agents_on_vm: 0,
    };
    expect(ComputerSettings.parse(ok)).toEqual(ok);
    expect(ComputerSettings.safeParse({ ...ok, root_enabled: undefined }).success).toBe(false);
    expect(ComputerSettings.safeParse({ ...ok, root_enabled: 'yes' }).success).toBe(false);
  });

  it('accepts root_enabled in a PUT body as a boolean or left out, and rejects others', () => {
    const base = { isolated: true, shared_enabled: false, expected_version: 0 };
    expect(PutComputerSettings.safeParse({ ...base, root_enabled: true }).success).toBe(true);
    expect(PutComputerSettings.safeParse({ ...base, root_enabled: false }).success).toBe(true);
    expect(PutComputerSettings.safeParse(base).success).toBe(true);
    expect(PutComputerSettings.safeParse({ ...base, root_enabled: 'yes' }).success).toBe(false);
    expect(PutComputerSettings.safeParse({ ...base, root_enabled: null }).success).toBe(false);
  });

  it('parses a restart body strictly', () => {
    expect(RestartComputer.parse({ confirm_stop_programs: true })).toEqual({
      confirm_stop_programs: true,
    });
    expect(RestartComputer.safeParse({ confirm_stop_programs: 'yes' }).success).toBe(false);
    expect(RestartComputer.safeParse({ confirm_stop_programs: true, vcpus: 4 }).success).toBe(
      false,
    );
  });

  it('accepts reset_system_disk in the agent restart body as a boolean or left out', () => {
    const base = { confirm_stop_programs: false };
    expect(RestartComputer.parse({ ...base, reset_system_disk: true }).reset_system_disk).toBe(
      true,
    );
    expect(RestartComputer.safeParse(base).success).toBe(true);
    expect(RestartComputer.safeParse({ ...base, reset_system_disk: 'yes' }).success).toBe(false);
    expect(RestartComputer.safeParse({ ...base, reset_system_disk: null }).success).toBe(false);
  });

  it('parses the shared restart body with both flags optional and strict', () => {
    expect(RestartSharedComputer.parse({})).toEqual({});
    const both = { confirm_stop_programs: true, reset_system_disk: true };
    expect(RestartSharedComputer.parse(both)).toEqual(both);
    expect(RestartSharedComputer.safeParse({ reset_system_disk: 1 }).success).toBe(false);
    expect(RestartSharedComputer.safeParse({ confirm_stop_programs: 'yes' }).success).toBe(false);
    expect(RestartSharedComputer.safeParse({ vcpus: 4 }).success).toBe(false);
  });

  it('parses the shared computer status and refuses a malformed one', () => {
    const agent = { id: '01JABCDEFGHJKMNPQRSTVWXYZ0', handle: 'ada', name: 'Ada' };
    const ok = {
      exists: true,
      vm_id: 'vm-1',
      state: 'running',
      version: 3,
      agents: [agent],
      programs_running: false,
      root_agents: [agent],
    };
    expect(SharedComputerStatus.parse(ok)).toEqual(ok);
    const none = { ...ok, exists: false, vm_id: '', state: '', version: 0, agents: [] };
    expect(SharedComputerStatus.parse({ ...none, root_agents: [] }).exists).toBe(false);
    expect(SharedComputerStatus.safeParse({ ...ok, version: -1 }).success).toBe(false);
    expect(SharedComputerStatus.safeParse({ ...ok, agents: [{ id: 'x' }] }).success).toBe(false);
    expect(SharedComputerStatus.safeParse({ ...ok, root_agents: undefined }).success).toBe(false);
    expect(SharedComputerStatus.safeParse({ ...ok, programs_running: 'no' }).success).toBe(false);
  });

  it('parses an approved package with or without its source and rejects an unknown one', () => {
    const base = { name: 'htop', approvedAt: '2026-11-01T09:00:00Z' };
    expect(ApprovedPackage.parse(base)).toEqual(base);
    expect(ApprovedPackage.parse({ ...base, source: 'local' }).source).toBe('local');
    expect(ApprovedPackage.parse({ ...base, source: 'apt' }).source).toBe('apt');
    expect(ApprovedPackage.safeParse({ ...base, source: 'deb' }).success).toBe(false);
  });

  it('requires autoReinstall on the packages list', () => {
    const ok = { approved: [], offer: null, shared: true, autoReinstall: false };
    expect(ComputerPackages.parse(ok)).toEqual(ok);
    expect(ComputerPackages.safeParse({ approved: [], offer: null, shared: true }).success).toBe(
      false,
    );
  });

  it('parses the package settings body strictly and its response', () => {
    expect(PutPackageSettings.parse({ autoReinstall: true })).toEqual({ autoReinstall: true });
    expect(PutPackageSettings.safeParse({}).success).toBe(false);
    expect(PutPackageSettings.safeParse({ autoReinstall: 'yes' }).success).toBe(false);
    expect(PutPackageSettings.safeParse({ autoReinstall: true, x: 1 }).success).toBe(false);
    expect(PackageSettings.parse({ autoReinstall: false })).toEqual({ autoReinstall: false });
  });
});
