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

/** Response of `GET /v1/agents/{id}/computer`. */
export const ComputerStatus = z.object({
  state: ComputerViewState,
  /** Estimated seconds until the computer is running; 0 when it already is. */
  eta_seconds: z.number().int().min(0),
  /** Bumped on every input-lock change. */
  lock_version: z.number().int().min(0),
});
/** Inferred type of {@link ComputerStatus}. */
export type ComputerStatus = z.infer<typeof ComputerStatus>;

/** Response of `POST /v1/agents/{id}/computer/view-ticket`: a single-use stream ticket. */
export const ComputerViewTicket = z.object({
  ticket: z.string().min(1),
  expires_in: z.literal(COMPUTER_VIEW_TICKET_TTL_SECONDS),
});
/** Inferred type of {@link ComputerViewTicket}. */
export type ComputerViewTicket = z.infer<typeof ComputerViewTicket>;
