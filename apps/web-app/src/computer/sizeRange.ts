import type { ComputerSettings } from '@magnet/api-contract';

export type SizeField = 'vcpus' | 'mem_mib' | 'workspace_gib';

export const SIZE_FIELDS: readonly SizeField[] = ['vcpus', 'mem_mib', 'workspace_gib'];

export type SizeDraft = Record<SizeField, number | null>;

export type ResolvedSize = Record<SizeField, number>;

export const SIZE_LABELS: Record<SizeField, { name: string; unit: string }> = {
  vcpus: { name: 'CPU', unit: 'vCPUs' },
  mem_mib: { name: 'Memory', unit: 'MiB' },
  workspace_gib: { name: 'Disk', unit: 'GiB' },
};

const DEFAULTS = {
  vcpus: 'default_vcpus',
  mem_mib: 'default_mem_mib',
  workspace_gib: 'default_workspace_gib',
} as const;
const MAXIMA = {
  vcpus: 'max_vcpus',
  mem_mib: 'max_mem_mib',
  workspace_gib: 'max_workspace_gib',
} as const;
export type SizePreset = 'standard' | 'dev';

const DEV_VCPUS = 4;
const DEV_MEM_MIB = 8192;
const DEV_WORKSPACE_GIB = 40;

export const SIZE_PRESETS: Record<SizePreset, { label: string; wanted: SizeDraft }> = {
  standard: { label: 'Standard', wanted: { vcpus: null, mem_mib: null, workspace_gib: null } },
  dev: {
    label: 'Dev',
    wanted: { vcpus: DEV_VCPUS, mem_mib: DEV_MEM_MIB, workspace_gib: DEV_WORKSPACE_GIB },
  },
};

export function storedSize(s: ComputerSettings): SizeDraft {
  return { vcpus: s.vcpus, mem_mib: s.mem_mib, workspace_gib: s.workspace_gib };
}

export function limitsOf(s: ComputerSettings, field: SizeField): { min: number; max: number } {
  const floor = s[DEFAULTS[field]];
  const stored = field === 'workspace_gib' ? (s.workspace_gib ?? 0) : 0;
  return { min: Math.max(floor, stored), max: s[MAXIMA[field]] };
}

export function presetDraft(s: ComputerSettings, preset: SizePreset): SizeDraft {
  const { wanted } = SIZE_PRESETS[preset];
  const draft = { ...wanted };
  for (const field of SIZE_FIELDS) {
    const { min, max } = limitsOf(s, field);
    draft[field] = Math.min(max, Math.max(min, wanted[field] ?? min));
  }
  return draft;
}

export function rangeProblem(
  s: ComputerSettings,
  draft: SizeDraft,
  field: SizeField,
): string | null {
  if (draft[field] === s[field]) return null;
  const { name, unit } = SIZE_LABELS[field];
  const { min, max } = limitsOf(s, field);
  const value = draft[field] ?? s[DEFAULTS[field]];
  if (Number.isInteger(value) && value >= min && value <= max) return null;
  return `${name} must be a whole number from ${min} to ${max} ${unit}.`;
}

export function inputLimitsOf(s: ComputerSettings, field: SizeField): { min: number; max: number } {
  const { min, max } = limitsOf(s, field);
  const stored = s[field];
  if (stored === null) return { min, max };
  return { min: Math.min(min, stored), max: Math.max(max, stored) };
}

export function sizeInvalid(s: ComputerSettings, draft: SizeDraft): boolean {
  return SIZE_FIELDS.some((field) => rangeProblem(s, draft, field) !== null);
}

export function resolvedStored(s: ComputerSettings): ResolvedSize {
  return {
    vcpus: s.vcpus ?? s.default_vcpus,
    mem_mib: s.mem_mib ?? s.default_mem_mib,
    workspace_gib: s.workspace_gib ?? s.default_workspace_gib,
  };
}

export function bootedSize(s: ComputerSettings): ResolvedSize | null {
  const { booted_vcpus: vcpus, booted_mem_mib: memMib, booted_workspace_gib: disk } = s;
  if (vcpus === null || memMib === null || disk === null) return null;
  return { vcpus, mem_mib: memMib, workspace_gib: disk };
}

export function sizePending(s: ComputerSettings): boolean {
  const booted = bootedSize(s);
  if (booted === null) return false;
  const stored = resolvedStored(s);
  return SIZE_FIELDS.some((field) => booted[field] !== stored[field]);
}

export function describeSize(size: ResolvedSize): string {
  const cpu = `${size.vcpus} ${size.vcpus === 1 ? 'vCPU' : 'vCPUs'}`;
  return `${cpu}, ${size.mem_mib} MiB, ${size.workspace_gib} GiB`;
}

export function sizeChanged(s: ComputerSettings, draft: SizeDraft): boolean {
  const stored = storedSize(s);
  return SIZE_FIELDS.some((field) => draft[field] !== stored[field]);
}

export const SIZE_REFUSAL_TEXT: Record<string, string> = {
  size_above_cap: 'That size is above what this deployment allows. Lower it and save again.',
  size_below_default: 'That size is below the default. Raise it or leave the field empty.',
  workspace_cannot_shrink: 'The disk can only grow. Enter at least the current disk size.',
};

export const SIZE_FAILURE_TEXT: Record<string, string> = {
  host_memory_insufficient:
    'The host has too little free memory for this size, so the computer kept its old size.',
  workspace_grow_failed: 'The disk could not be made larger, so the computer kept its old size.',
  boot_failed: 'The computer did not start with this size, so it kept its old size.',
  size_above_cap:
    'This size is above what the deployment allows now, so the computer kept its old size.',
};
