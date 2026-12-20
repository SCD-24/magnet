import type { ComputerSettings, ComputerSettingsSaved } from '@magnet/api-contract';

export function settingsFixture(over: Partial<ComputerSettings> = {}): ComputerSettings {
  return {
    isolated: false,
    shared_enabled: false,
    root_enabled: false,
    version: 0,
    vcpus: null,
    mem_mib: null,
    workspace_gib: null,
    default_vcpus: 2,
    default_mem_mib: 2048,
    default_workspace_gib: 10,
    max_vcpus: 8,
    max_mem_mib: 16_384,
    max_workspace_gib: 100,
    booted_vcpus: null,
    booted_mem_mib: null,
    booted_workspace_gib: null,
    size_failure_reason: null,
    programs_running: false,
    agents_on_vm: 0,
    ...over,
  };
}

export function savedFixture(over: Partial<ComputerSettings> = {}): ComputerSettingsSaved {
  return { ...settingsFixture(over), applies_on_next_wake: true };
}
