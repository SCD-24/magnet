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

/**
 * An agent's computer settings, `GET /v1/agents/{id}/computer/settings`. By default an agent
 * works in the user's one shared VM; `isolated` gives it a VM of its own, and `shared_enabled`
 * mounts the user's /shared folder into that isolated VM (a shared VM always has it, so the flag
 * only matters while `isolated` is true). A change applies the next time the computer wakes.
 */
export const ComputerSettings = z.object({
  /** True when the agent has its own VM instead of the user's shared one. */
  isolated: z.boolean(),
  /** Whether an isolated VM gets the user's /shared folder. */
  shared_enabled: z.boolean(),
  /** Optimistic-concurrency version; 0 while the settings were never saved (defaults). */
  version: z.number().int().min(0),
});
/** Inferred type of {@link ComputerSettings}. */
export type ComputerSettings = z.infer<typeof ComputerSettings>;

/** Body of `PUT /v1/agents/{id}/computer/settings`. */
export const PutComputerSettings = z
  .object({
    isolated: z.boolean(),
    shared_enabled: z.boolean(),
    /** The `version` the client saw (0 when never saved); a stale one is refused with 409. */
    expected_version: z.number().int().min(0).max(COMPUTER_SETTINGS_MAX_VERSION),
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
