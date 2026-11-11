import { z } from 'zod';

/** Seconds a computer view ticket stays valid after it is issued. */
export const COMPUTER_VIEW_TICKET_TTL_SECONDS = 60;

/** Maximum viewers that may watch one agent's desktop at the same time. */
export const COMPUTER_MAX_VIEWERS = 3;

/** Subprotocol prefix that carries the bearer token on the stream upgrade (browsers cannot set headers). */
export const COMPUTER_STREAM_BEARER_PROTOCOL = 'bearer.';

/**
 * WebSocket close codes of `GET /v1/computer/stream`. Failures before the upgrade are plain
 * HTTP statuses instead (401 bad, expired or replayed ticket or auth; 403 wrong user or agent).
 */
export const ComputerStreamClose = {
  /** The viewer's access token expired (sign-out); sign in again and get a new ticket. */
  sessionEnded: 4401,
  /** The agent no longer exists. */
  agentGone: 4404,
  /** The desktop's VM is no longer running (asleep or stopped). */
  vmSleeping: 4409,
  /** The desktop already has {@link COMPUTER_MAX_VIEWERS} viewers. */
  viewerLimit: 4429,
  /** The Computer Runtime is unreachable or the desktop stream failed. */
  upstreamFailed: 4502,
} as const;

/**
 * What the viewer sees of an agent's computer: `asleep` (paused, hibernated or never started),
 * `waking`, `agent` or `user` (running; who holds the input lock) or `offline` (failed,
 * archived or unreachable).
 */
export const ComputerViewState = z.enum(['asleep', 'waking', 'agent', 'user', 'offline']);
/** Inferred type of {@link ComputerViewState}. */
export type ComputerViewState = z.infer<typeof ComputerViewState>;

/** State of an agent's own (isolated) VM: `running`, `waking`, `asleep` (paused or hibernated) or `offline`. */
export const OwnComputerState = z.enum(['running', 'waking', 'asleep', 'offline']);
/** Inferred type of {@link OwnComputerState}. */
export type OwnComputerState = z.infer<typeof OwnComputerState>;

/** An agent's own VM that lingers while its settings place the agent on the shared VM. */
export const OwnComputer = z.object({
  state: OwnComputerState,
  /** Unix seconds of the VM's last activity. */
  last_active_at: z.number().int().min(0),
});
/** Inferred type of {@link OwnComputer}. */
export type OwnComputer = z.infer<typeof OwnComputer>;

/** Response of `GET /v1/agents/{id}/computer`. */
export const ComputerStatus = z.object({
  state: ComputerViewState,
  /** Estimated seconds until the computer is running; 0 when it already is. */
  eta_seconds: z.number().int().min(0),
  /** Bumped on every input-lock change. */
  lock_version: z.number().int().min(0),
  /** True while the agent has asked the user for control and waits (the agent still drives). */
  control_requested: z.boolean().optional(),
  /**
   * False when this deployment has no real VM driver yet, so agent computers cannot run at all
   * (the state is then `offline`). Absent or true otherwise.
   */
  available: z.boolean().optional(),
  /**
   * The agent's own VM while its settings place it on the shared VM (deletable with
   * `DELETE /v1/agents/{id}/computer/own`). Absent when there is none.
   */
  own_computer: OwnComputer.optional(),
});
/** Inferred type of {@link ComputerStatus}. */
export type ComputerStatus = z.infer<typeof ComputerStatus>;

/** Response of `POST /v1/agents/{id}/computer/view-ticket`: a single-use stream ticket. */
export const ComputerViewTicket = z.object({
  ticket: z.string().min(1),
  expires_in: z.literal(COMPUTER_VIEW_TICKET_TTL_SECONDS),
  /** Id of the viewer (tab) this ticket opens; pass it as `viewer_id` when this tab takes over. */
  viewer_id: z.string().min(1).optional(),
});
/** Inferred type of {@link ComputerViewTicket}. */
export type ComputerViewTicket = z.infer<typeof ComputerViewTicket>;

/** What the user asks of the input lock: take it from the agent, or give it back. */
export const ComputerControlAction = z.enum(['take_over', 'hand_back']);
/** Inferred type of {@link ComputerControlAction}. */
export type ComputerControlAction = z.infer<typeof ComputerControlAction>;

/** Body of `POST /v1/agents/{id}/computer/control`. */
export const ComputerControlRequest = z.object({
  action: ComputerControlAction,
  /** The `lock_version` the client saw; a stale one is refused with 409 `lock_conflict`. */
  lock_version: z.number().int().min(0),
  /**
   * The `viewer_id` of the ticket whose stream takes over: only that viewer's input is forwarded.
   * Without it every stream of the user may send input (older clients).
   */
  viewer_id: z
    .string()
    .regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/)
    .optional(),
});
/** Inferred type of {@link ComputerControlRequest}. */
export type ComputerControlRequest = z.infer<typeof ComputerControlRequest>;

/** Response of `POST /v1/agents/{id}/computer/control`: the lock after the change. */
export const ComputerControlResponse = z.object({
  /** Who holds the input lock. */
  lock: z.enum(['agent', 'user']),
  /** Bumped on every lock change. */
  lock_version: z.number().int().min(0),
  /** True while the agent has asked the user for control. */
  control_requested: z.boolean(),
  /** Unix seconds at which the current state lapses back to the agent; 0 at rest. */
  expires_at: z.number().int().min(0),
});
/** Inferred type of {@link ComputerControlResponse}. */
export type ComputerControlResponse = z.infer<typeof ComputerControlResponse>;

/**
 * Largest `expected_version` a client may send; the settings version is a Postgres int4.
 */
export const COMPUTER_SETTINGS_MAX_VERSION = 2_147_483_647;

/** Largest vCPU count a client may send; the runtime's per-host cap is the real limit. */
export const COMPUTER_VCPUS_LIMIT = 256;
/** Largest memory (MiB) a client may send; the runtime's per-host cap is the real limit. */
export const COMPUTER_MEM_MIB_LIMIT = 4_194_304;
/** Largest disk (GiB) a client may send; the runtime's per-host cap is the real limit. */
export const COMPUTER_WORKSPACE_GIB_LIMIT = 65_536;

/** Why the last size change did not take effect on the running computer. */
export const COMPUTER_SIZE_FAILURE_REASONS = [
  'host_memory_insufficient',
  'workspace_grow_failed',
  'boot_failed',
  'size_above_cap',
] as const;

/** Refusals of a size save (HTTP 400); the code is the `code` of the error body. */
export const COMPUTER_SIZE_REFUSALS = [
  'size_above_cap',
  'size_below_default',
  'workspace_cannot_shrink',
] as const;

/** Refusals of a restart (HTTP 409); the code is the `code` of the error body. */
export const COMPUTER_RESTART_REFUSALS = [
  'restart_input_held',
  'restart_tasks_unfinished',
  'restart_programs_running',
  'restart_in_progress',
  'restart_conflict',
] as const;

/**
 * An agent's computer settings, `GET /v1/agents/{id}/computer/settings`. By default an agent
 * works in the user's one shared VM; `isolated` gives it a VM of its own, and `shared_enabled`
 * mounts the user's /shared folder into that isolated VM (a shared VM always has it, so the flag
 * only matters while `isolated` is true). The placement applies the next time the computer wakes;
 * a size applies when the computer restarts.
 */
export const ComputerSettings = z.object({
  /** True when the agent has its own VM instead of the user's shared one. */
  isolated: z.boolean(),
  /** Whether an isolated VM gets the user's /shared folder. */
  shared_enabled: z.boolean(),
  /** Whether the user allows this agent to run commands as root. */
  root_enabled: z.boolean(),
  /** Optimistic-concurrency version; 0 while the settings were never saved (defaults). */
  version: z.number().int().min(0),
  /** Stored vCPUs of an isolated VM; null means the default. */
  vcpus: z.number().int().positive().nullable(),
  /** Stored memory in MiB; null means the default. */
  mem_mib: z.number().int().positive().nullable(),
  /** Stored disk in GiB; null means the default. It can only grow. */
  workspace_gib: z.number().int().positive().nullable(),
  /** The deployment defaults (also the smallest size). */
  default_vcpus: z.number().int().min(0),
  default_mem_mib: z.number().int().min(0),
  default_workspace_gib: z.number().int().min(0),
  /** The largest sizes the deployment allows. */
  max_vcpus: z.number().int().min(0),
  max_mem_mib: z.number().int().min(0),
  max_workspace_gib: z.number().int().min(0),
  /** The size the running computer booted with; null while unknown. */
  booted_vcpus: z.number().int().nullable(),
  booted_mem_mib: z.number().int().nullable(),
  booted_workspace_gib: z.number().int().nullable(),
  /** Why the stored size is not running; null when nothing failed. */
  size_failure_reason: z.string().nullable(),
  /** True while the computer runs background programs a restart would stop. */
  programs_running: z.boolean(),
  /** Agents on the agent's VM; 0 when it has none yet. */
  agents_on_vm: z.number().int().min(0),
});
/** Inferred type of {@link ComputerSettings}. */
export type ComputerSettings = z.infer<typeof ComputerSettings>;

/**
 * Body of `PUT /v1/agents/{id}/computer/settings`. A size field left out keeps the stored value;
 * `null` clears it back to the default.
 */
export const PutComputerSettings = z
  .object({
    isolated: z.boolean(),
    shared_enabled: z.boolean(),
    /** Whether the agent may run commands as root; left out keeps the stored value. */
    root_enabled: z.boolean().optional(),
    /** The `version` the client saw (0 when never saved); a stale one is refused with 409. */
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
/** Inferred type of {@link PutComputerSettings}. */
export type PutComputerSettings = z.infer<typeof PutComputerSettings>;

/** Response of `PUT /v1/agents/{id}/computer/settings`: the saved settings. */
export const ComputerSettingsSaved = ComputerSettings.extend({
  /** Always true: the new settings take effect the next time the computer wakes. */
  applies_on_next_wake: z.literal(true),
});
/** Inferred type of {@link ComputerSettingsSaved}. */
export type ComputerSettingsSaved = z.infer<typeof ComputerSettingsSaved>;

/** Body of `POST /v1/agents/{id}/computer/restart`. */
export const RestartComputer = z
  .object({
    /** True when the user agreed that background programs stop and do not come back. */
    confirm_stop_programs: z.boolean(),
    /** True to boot onto a fresh system disk; the workspace volume is kept. Absent means false. */
    reset_system_disk: z.boolean().optional(),
  })
  .strict();
/** Inferred type of {@link RestartComputer}. */
export type RestartComputer = z.infer<typeof RestartComputer>;

/** Body of `POST /v1/computer/restart`: restarts the user's shared computer. */
export const RestartSharedComputer = z
  .object({
    /** True when the user agreed that background programs stop and do not come back. Absent means false. */
    confirm_stop_programs: z.boolean().optional(),
    /** True to boot onto a fresh system disk; the workspace volume is kept. Absent means false. */
    reset_system_disk: z.boolean().optional(),
  })
  .strict();
/** Inferred type of {@link RestartSharedComputer}. */
export type RestartSharedComputer = z.infer<typeof RestartSharedComputer>;

/** An agent on or placed on the shared computer, as the registry names it. */
export const SharedComputerAgent = z.object({
  id: z.string(),
  handle: z.string(),
  name: z.string(),
});
/** Inferred type of {@link SharedComputerAgent}. */
export type SharedComputerAgent = z.infer<typeof SharedComputerAgent>;

/** Response of `GET /v1/computer`: the user's shared computer. It never wakes the VM. */
export const SharedComputerStatus = z.object({
  /** False when the user has no shared computer yet; the other fields are then empty. */
  exists: z.boolean(),
  vm_id: z.string(),
  state: z.string(),
  version: z.number().int().min(0),
  /** The agents on the computer. */
  agents: z.array(SharedComputerAgent),
  /** Whether programs run on the computer; true when that cannot be told. */
  programs_running: z.boolean(),
  /** The agents placed on the shared computer whose settings enable root. */
  root_agents: z.array(SharedComputerAgent),
});
/** Inferred type of {@link SharedComputerStatus}. */
export type SharedComputerStatus = z.infer<typeof SharedComputerStatus>;

/** Response of `POST /v1/agents/{id}/computer/restart`: the computer after the restart began. */
export const ComputerRestarted = z.object({
  vm_id: z.string(),
  state: z.string(),
  version: z.number().int().min(0),
});
/** Inferred type of {@link ComputerRestarted}. */
export type ComputerRestarted = z.infer<typeof ComputerRestarted>;

/** Shape of a package name the runtime accepts (apt style: lowercase, digits, `+`, `.`, `-`). */
export const PACKAGE_NAME_PATTERN = /^[a-z0-9][a-z0-9+.-]{1,62}$/;

/** A package whose install failed, with the installer's reason. */
export const PackageFailure = z.object({
  package: z.string(),
  reason: z.string(),
});
/** Inferred type of {@link PackageFailure}. */
export type PackageFailure = z.infer<typeof PackageFailure>;

/** A package the user approved to be installed on every wake. */
export const ApprovedPackage = z.object({
  name: z.string(),
  /** RFC 3339 time of the approval. */
  approvedAt: z.string(),
  /** Where it installs from: `apt` (the VM's repositories) or `local` (a downloaded file). Absent means apt. */
  source: z.enum(['apt', 'local']).optional(),
});
/** Inferred type of {@link ApprovedPackage}. */
export type ApprovedPackage = z.infer<typeof ApprovedPackage>;

/** A runtime proposal to reinstall packages after a new VM image, awaiting the user's answer. */
export const ComputerPackageOffer = z.object({
  id: z.string(),
  packages: z.array(z.string()),
  status: z.enum(['pending', 'installing', 'done']),
  /** RFC 3339 time the offer was made. */
  createdAt: z.string(),
  /** Packages installed so far. */
  installed: z.array(z.string()),
  /** Packages whose install failed. */
  failed: z.array(PackageFailure),
});
/** Inferred type of {@link ComputerPackageOffer}. */
export type ComputerPackageOffer = z.infer<typeof ComputerPackageOffer>;

/** Response of `GET /v1/agents/{id}/computer/packages`. */
export const ComputerPackages = z.object({
  approved: z.array(ApprovedPackage),
  /** The open reinstall offer; null when there is none. */
  offer: ComputerPackageOffer.nullable(),
  /** True when the agent works on the shared VM. */
  shared: z.boolean(),
  /** Whether approved packages reinstall by themselves after a VM reset (per user; default on). */
  autoReinstall: z.boolean(),
});
/** Inferred type of {@link ComputerPackages}. */
export type ComputerPackages = z.infer<typeof ComputerPackages>;

/** Body of `POST /v1/agents/{id}/computer/packages/offers/{offerId}`. */
export const AnswerPackageOffer = z
  .object({
    /** Offered packages to install again. */
    reinstall: z.array(z.string().regex(PACKAGE_NAME_PATTERN)),
    /** Offered packages to drop from the approved list. */
    forget: z.array(z.string().regex(PACKAGE_NAME_PATTERN)),
  })
  .strict();
/** Inferred type of {@link AnswerPackageOffer}. */
export type AnswerPackageOffer = z.infer<typeof AnswerPackageOffer>;

/** Response (202) of the offer answer: `installing`, or `done` when nothing is reinstalled. */
export const AnswerPackageOfferResult = z.object({
  status: z.enum(['installing', 'done']),
});
/** Inferred type of {@link AnswerPackageOfferResult}. */
export type AnswerPackageOfferResult = z.infer<typeof AnswerPackageOfferResult>;

/** Body of `PUT /v1/agents/{id}/computer/package-settings`. */
export const PutPackageSettings = z.object({ autoReinstall: z.boolean() }).strict();
/** Inferred type of {@link PutPackageSettings}. */
export type PutPackageSettings = z.infer<typeof PutPackageSettings>;

/** Response (200) of `PUT /v1/agents/{id}/computer/package-settings`: the saved switch. */
export const PackageSettings = z.object({ autoReinstall: z.boolean() });
/** Inferred type of {@link PackageSettings}. */
export type PackageSettings = z.infer<typeof PackageSettings>;
