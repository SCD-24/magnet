import { z } from 'zod';

export const COMPUTER_VIEW_TICKET_TTL_SECONDS = 60;

export const COMPUTER_MAX_VIEWERS = 3;

export const COMPUTER_STREAM_BEARER_PROTOCOL = 'bearer.';

export const ComputerStreamClose = {
  sessionEnded: 4401,
  agentGone: 4404,
  vmSleeping: 4409,
  viewerLimit: 4429,
  upstreamFailed: 4502,
} as const;

export const ComputerViewState = z.enum(['asleep', 'waking', 'agent', 'user', 'offline']);
export type ComputerViewState = z.infer<typeof ComputerViewState>;

export const OwnComputerState = z.enum(['running', 'waking', 'asleep', 'offline']);
export type OwnComputerState = z.infer<typeof OwnComputerState>;

export const OwnComputer = z.object({
  state: OwnComputerState,
  last_active_at: z.number().int().min(0),
});
export type OwnComputer = z.infer<typeof OwnComputer>;

export const ComputerStatus = z.object({
  state: ComputerViewState,
  eta_seconds: z.number().int().min(0),
  lock_version: z.number().int().min(0),
  control_requested: z.boolean().optional(),
  available: z.boolean().optional(),
  own_computer: OwnComputer.optional(),
});
export type ComputerStatus = z.infer<typeof ComputerStatus>;

export const ComputerViewTicket = z.object({
  ticket: z.string().min(1),
  expires_in: z.literal(COMPUTER_VIEW_TICKET_TTL_SECONDS),
  viewer_id: z.string().min(1).optional(),
});
export type ComputerViewTicket = z.infer<typeof ComputerViewTicket>;

export const ComputerControlAction = z.enum(['take_over', 'hand_back']);
export type ComputerControlAction = z.infer<typeof ComputerControlAction>;

export const ComputerControlRequest = z.object({
  action: ComputerControlAction,
  lock_version: z.number().int().min(0),
  viewer_id: z
    .string()
    .regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/)
    .optional(),
});
export type ComputerControlRequest = z.infer<typeof ComputerControlRequest>;

export const ComputerControlResponse = z.object({
  lock: z.enum(['agent', 'user']),
  lock_version: z.number().int().min(0),
  control_requested: z.boolean(),
  expires_at: z.number().int().min(0),
});
export type ComputerControlResponse = z.infer<typeof ComputerControlResponse>;

export const COMPUTER_SETTINGS_MAX_VERSION = 2_147_483_647;

export const COMPUTER_VCPUS_LIMIT = 256;
export const COMPUTER_MEM_MIB_LIMIT = 4_194_304;
export const COMPUTER_WORKSPACE_GIB_LIMIT = 65_536;

export const COMPUTER_SIZE_FAILURE_REASONS = [
  'host_memory_insufficient',
  'workspace_grow_failed',
  'boot_failed',
  'size_above_cap',
] as const;

export const COMPUTER_SIZE_REFUSALS = [
  'size_above_cap',
  'size_below_default',
  'workspace_cannot_shrink',
] as const;

export const COMPUTER_RESTART_REFUSALS = [
  'restart_input_held',
  'restart_tasks_unfinished',
  'restart_programs_running',
  'restart_in_progress',
  'restart_conflict',
] as const;

export const ComputerSettings = z.object({
  isolated: z.boolean(),
  shared_enabled: z.boolean(),
  root_enabled: z.boolean(),
  version: z.number().int().min(0),
  vcpus: z.number().int().positive().nullable(),
  mem_mib: z.number().int().positive().nullable(),
  workspace_gib: z.number().int().positive().nullable(),
  default_vcpus: z.number().int().min(0),
  default_mem_mib: z.number().int().min(0),
  default_workspace_gib: z.number().int().min(0),
  max_vcpus: z.number().int().min(0),
  max_mem_mib: z.number().int().min(0),
  max_workspace_gib: z.number().int().min(0),
  booted_vcpus: z.number().int().nullable(),
  booted_mem_mib: z.number().int().nullable(),
  booted_workspace_gib: z.number().int().nullable(),
  size_failure_reason: z.string().nullable(),
  programs_running: z.boolean(),
  agents_on_vm: z.number().int().min(0),
});
export type ComputerSettings = z.infer<typeof ComputerSettings>;

export const PutComputerSettings = z
  .object({
    isolated: z.boolean(),
    shared_enabled: z.boolean(),
    root_enabled: z.boolean().optional(),
    expected_version: z.number().int().min(0).max(COMPUTER_SETTINGS_MAX_VERSION),
    vcpus: z.number().int().positive().max(COMPUTER_VCPUS_LIMIT).nullable().optional(),
    mem_mib: z.number().int().positive().max(COMPUTER_MEM_MIB_LIMIT).nullable().optional(),
    workspace_gib: z
      .number()
      .int()
      .positive()
      .max(COMPUTER_WORKSPACE_GIB_LIMIT)
      .nullable()
      .optional(),
  })
  .strict();
export type PutComputerSettings = z.infer<typeof PutComputerSettings>;

export const ComputerSettingsSaved = ComputerSettings.extend({
  applies_on_next_wake: z.literal(true),
});
export type ComputerSettingsSaved = z.infer<typeof ComputerSettingsSaved>;

export const RestartComputer = z
  .object({
    confirm_stop_programs: z.boolean(),
    reset_system_disk: z.boolean().optional(),
  })
  .strict();
export type RestartComputer = z.infer<typeof RestartComputer>;

export const RestartSharedComputer = z
  .object({
    confirm_stop_programs: z.boolean().optional(),
    reset_system_disk: z.boolean().optional(),
  })
  .strict();
export type RestartSharedComputer = z.infer<typeof RestartSharedComputer>;

export const SharedComputerAgent = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
});
export type SharedComputerAgent = z.infer<typeof SharedComputerAgent>;

export const SharedComputerStatus = z.object({
  exists: z.boolean(),
  vm_id: z.string(),
  state: z.string(),
  version: z.number().int().min(0),
  agents: z.array(SharedComputerAgent),
  programs_running: z.boolean(),
  root_agents: z.array(SharedComputerAgent),
});
export type SharedComputerStatus = z.infer<typeof SharedComputerStatus>;

export const ComputerRestarted = z.object({
  vm_id: z.string(),
  state: z.string(),
  version: z.number().int().min(0),
});
export type ComputerRestarted = z.infer<typeof ComputerRestarted>;

export const PACKAGE_NAME_PATTERN = /^[a-z0-9][a-z0-9+.-]{1,62}$/;

export const PackageFailure = z.object({
  package: z.string(),
  reason: z.string(),
});
export type PackageFailure = z.infer<typeof PackageFailure>;

export const ApprovedPackage = z.object({
  name: z.string(),
  approvedAt: z.string(),
  source: z.enum(['apt', 'local']).optional(),
});
export type ApprovedPackage = z.infer<typeof ApprovedPackage>;

export const ComputerPackageOffer = z.object({
  id: z.string(),
  packages: z.array(z.string()),
  status: z.enum(['pending', 'installing', 'done']),
  createdAt: z.string(),
  installed: z.array(z.string()),
  failed: z.array(PackageFailure),
});
export type ComputerPackageOffer = z.infer<typeof ComputerPackageOffer>;

export const ComputerPackages = z.object({
  approved: z.array(ApprovedPackage),
  offer: ComputerPackageOffer.nullable(),
  shared: z.boolean(),
  autoReinstall: z.boolean(),
});
export type ComputerPackages = z.infer<typeof ComputerPackages>;

export const AnswerPackageOffer = z
  .object({
    reinstall: z.array(z.string().regex(PACKAGE_NAME_PATTERN)),
    forget: z.array(z.string().regex(PACKAGE_NAME_PATTERN)),
  })
  .strict();
export type AnswerPackageOffer = z.infer<typeof AnswerPackageOffer>;

export const AnswerPackageOfferResult = z.object({
  status: z.enum(['installing', 'done']),
});
export type AnswerPackageOfferResult = z.infer<typeof AnswerPackageOfferResult>;

export const PutPackageSettings = z.object({ autoReinstall: z.boolean() }).strict();
export type PutPackageSettings = z.infer<typeof PutPackageSettings>;

export const PackageSettings = z.object({ autoReinstall: z.boolean() });
export type PackageSettings = z.infer<typeof PackageSettings>;
