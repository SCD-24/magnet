import type { ComputerSettings } from '@magnet/api-contract';

/** The three size fields of an agent's own computer. */
export type SizeField = 'vcpus' | 'mem_mib' | 'workspace_gib';

/** The size fields in the order they are shown. */
export const SIZE_FIELDS: readonly SizeField[] = ['vcpus', 'mem_mib', 'workspace_gib'];

/** A size as typed: null means "the default". */
export type SizeDraft = Record<SizeField, number | null>;

/** A size with every field resolved to a number. */
export type ResolvedSize = Record<SizeField, number>;

/** What each field is called and measured in. */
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
/** The one-click sizes offered for an agent's own computer. */
export type SizePreset = 'standard' | 'dev';

const DEV_VCPUS = 4;
const DEV_MEM_MIB = 8192;
const DEV_WORKSPACE_GIB = 40;

/**
 * The wanted size of each preset. Standard is the deployment default (null); Dev is a size for
 * running an IDE and a build, to be clamped into the server's limits before use.
 */
export const SIZE_PRESETS: Record<SizePreset, { label: string; wanted: SizeDraft }> = {
  standard: { label: 'Standard', wanted: { vcpus: null, mem_mib: null, workspace_gib: null } },
  dev: {
    label: 'Dev',
    wanted: { vcpus: DEV_VCPUS, mem_mib: DEV_MEM_MIB, workspace_gib: DEV_WORKSPACE_GIB },
  },
};

/** The stored size fields of the settings (null = default). */
export function storedSize(s: ComputerSettings): SizeDraft {
  return { vcpus: s.vcpus, mem_mib: s.mem_mib, workspace_gib: s.workspace_gib };
}

/**
 * The smallest and largest value of a field. The disk can only grow, so its smallest value is the
 * stored one when that is above the default.
 */
export function limitsOf(s: ComputerSettings, field: SizeField): { min: number; max: number } {
  const floor = s[DEFAULTS[field]];
  const stored = field === 'workspace_gib' ? (s.workspace_gib ?? 0) : 0;
  return { min: Math.max(floor, stored), max: s[MAXIMA[field]] };
}

/**
 * The draft a preset fills: each field is the preset's wanted size (the default when it wants
 * none) held inside the field's limits, so the disk is never below the stored one and no field
 * is outside what the server accepts.
 */
export function presetDraft(s: ComputerSettings, preset: SizePreset): SizeDraft {
  const { wanted } = SIZE_PRESETS[preset];
  const draft = { ...wanted };
  for (const field of SIZE_FIELDS) {
    const { min, max } = limitsOf(s, field);
    draft[field] = Math.min(max, Math.max(min, wanted[field] ?? min));
  }
  return draft;
}

/**
 * Plain words for a value outside its range, or null when it is fine (empty means default). A
 * value left as it is stored stands, as the server keeps it, even when the range has moved since.
 */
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

/** The range the input accepts: the field's range, widened to take the stored value as it is. */
export function inputLimitsOf(s: ComputerSettings, field: SizeField): { min: number; max: number } {
  const { min, max } = limitsOf(s, field);
  const stored = s[field];
  if (stored === null) return { min, max };
  return { min: Math.min(min, stored), max: Math.max(max, stored) };
}

/** True when any size field is out of range. */
export function sizeInvalid(s: ComputerSettings, draft: SizeDraft): boolean {
  return SIZE_FIELDS.some((field) => rangeProblem(s, draft, field) !== null);
}

/** The stored size with defaults filled in. */
export function resolvedStored(s: ComputerSettings): ResolvedSize {
  return {
    vcpus: s.vcpus ?? s.default_vcpus,
    mem_mib: s.mem_mib ?? s.default_mem_mib,
    workspace_gib: s.workspace_gib ?? s.default_workspace_gib,
  };
}

/** The size the running computer booted with, or null while it is unknown. */
export function bootedSize(s: ComputerSettings): ResolvedSize | null {
  const { booted_vcpus: vcpus, booted_mem_mib: memMib, booted_workspace_gib: disk } = s;
  if (vcpus === null || memMib === null || disk === null) return null;
  return { vcpus, mem_mib: memMib, workspace_gib: disk };
}

/** True when the computer runs with a size other than the stored one, so a restart would change it. */
export function sizePending(s: ComputerSettings): boolean {
  const booted = bootedSize(s);
  if (booted === null) return false;
  const stored = resolvedStored(s);
  return SIZE_FIELDS.some((field) => booted[field] !== stored[field]);
}

/** A size in words, such as "2 vCPUs, 2048 MiB, 10 GiB". */
export function describeSize(size: ResolvedSize): string {
  const cpu = `${size.vcpus} ${size.vcpus === 1 ? 'vCPU' : 'vCPUs'}`;
  return `${cpu}, ${size.mem_mib} MiB, ${size.workspace_gib} GiB`;
}

/** Whether the draft size differs from the stored one. */
export function sizeChanged(s: ComputerSettings, draft: SizeDraft): boolean {
  const stored = storedSize(s);
  return SIZE_FIELDS.some((field) => draft[field] !== stored[field]);
}

/** Plain words for each size refusal the server can answer. */
export const SIZE_REFUSAL_TEXT: Record<string, string> = {
  size_above_cap: 'That size is above what this deployment allows. Lower it and save again.',
  size_below_default: 'That size is below the default. Raise it or leave the field empty.',
  workspace_cannot_shrink: 'The disk can only grow. Enter at least the current disk size.',
};

/** Plain words for why the stored size is not running. */
export const SIZE_FAILURE_TEXT: Record<string, string> = {
  host_memory_insufficient:
    'The host has too little free memory for this size, so the computer kept its old size.',
  workspace_grow_failed: 'The disk could not be made larger, so the computer kept its old size.',
  boot_failed: 'The computer did not start with this size, so it kept its old size.',
  size_above_cap:
    'This size is above what the deployment allows now, so the computer kept its old size.',
};
