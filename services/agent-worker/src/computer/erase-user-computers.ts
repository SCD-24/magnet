/**
 * Stage 3 (`agents`) of the account erasure worker, the VM part (#171,
 * docs/architecture/account-erasure-worker.md §4 "Stage 3, the VMs"): destroy every VM of the user
 * through computer-runtime's `EraseUserComputers`, and only then let the agents be purged.
 *
 * Order is a rule, not a preference: `registry.purge_agent` deletes the agent rows, and once an
 * isolated VM's agent row is gone Postgres refuses the claim the erase needs, so the VM's files
 * could never be destroyed. The agents are therefore purged only after a call answered
 * `remaining = 0`. Any error, and any `remaining > 0`, is "not done": nothing here throws and
 * nothing here marks anything finished.
 */
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { Computer } from '@magnet/guard-proto';
import { buildTransport } from './client.js';
import type { ComputerClientOptions } from './client.js';

/** Pattern of a user id (an uppercase ULID); the id is checked again before it is sent. */
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Upper bound on one `EraseUserComputers` call: it destroys every VM of the user in turn. */
export const ERASE_COMPUTERS_TIMEOUT_MS = 600_000;

/** Calls one run of the stage makes at most; a user with more VMs than this finishes next run. */
export const ERASE_COMPUTERS_MAX_CALLS = 20;

/** What one `EraseUserComputers` call answered. */
export interface EraseComputersAnswer {
  /** VMs destroyed and deleted by the call. */
  destroyed: number;
  /** The user's VM rows left after the call; only 0 means the files are gone. */
  remaining: number;
}

/** The one computer-runtime call the stage needs. */
export interface ComputerEraser {
  eraseUserComputers(userId: string): Promise<EraseComputersAnswer>;
}

/**
 * Why the VM step is not done. Short codes only: no user id, VM id or runtime message in them.
 * - `invalid_user`: the user id is not a ULID; nothing was called.
 * - `cold_tier_unavailable`: the cold tier is down; the runtime destroyed nothing more. Retry.
 * - `erasure_not_running`: the runtime found no running, past-grace erasure request for the user.
 * - `remaining`: VMs are left (busy or a destroy that failed); retry.
 * - `no_progress`: a call destroyed nothing and rows remain; the run stops, the next run retries.
 * - `too_many_calls`: the per-run call cap was reached with VMs left.
 * - `error:<code>`: any other failure, by Connect code name (for example `error:unavailable`).
 */
export type ComputersNotDone =
  | 'invalid_user'
  | 'cold_tier_unavailable'
  | 'erasure_not_running'
  | 'remaining'
  | 'no_progress'
  | 'too_many_calls'
  | `error:${string}`;

/** The outcome of the VM step. `done` only when a call answered `remaining = 0`. */
export type ComputersStageResult =
  | { done: true; destroyed: number }
  | { done: false; reason: ComputersNotDone; destroyed: number; remaining?: number };

/** Why a failed call is not done: the runtime's two known refusals, else the code name. */
function failureReason(error: unknown): ComputersNotDone {
  const e = ConnectError.from(error);
  if (e.code === Code.Unavailable && e.rawMessage === 'cold_tier_unavailable') {
    return 'cold_tier_unavailable';
  }
  if (e.code === Code.FailedPrecondition && e.rawMessage === 'erasure_not_running') {
    return 'erasure_not_running';
  }
  return `error:${Code[e.code]?.toLowerCase() ?? 'unknown'}`;
}

/** Whether the answer is two non-negative integers; anything else is not trusted as "done". */
function wellFormed(a: EraseComputersAnswer): boolean {
  return [a.destroyed, a.remaining].every((n) => Number.isInteger(n) && n >= 0);
}

/**
 * Destroy every VM of the user and report whether none is left. Calls the runtime until a call
 * answers `remaining = 0`, stops at the first error, at a call that made no progress, and after
 * {@link ERASE_COMPUTERS_MAX_CALLS} calls. Idempotent: a user with no VM answers done at once.
 * @param computers - the runtime client.
 * @param userId - the user from the database gate (a ULID); never a value from a request.
 * @returns the outcome; never throws.
 */
export async function eraseUserComputersStage(
  computers: ComputerEraser,
  userId: string,
): Promise<ComputersStageResult> {
  if (!ULID.test(userId)) return { done: false, reason: 'invalid_user', destroyed: 0 };
  let destroyed = 0;
  for (let call = 0; call < ERASE_COMPUTERS_MAX_CALLS; call += 1) {
    let answer: EraseComputersAnswer;
    try {
      answer = await computers.eraseUserComputers(userId);
    } catch (error) {
      return { done: false, reason: failureReason(error), destroyed };
    }
    if (!wellFormed(answer)) return { done: false, reason: 'error:malformed_answer', destroyed };
    destroyed += answer.destroyed;
    if (answer.remaining === 0) return { done: true, destroyed };
    if (answer.destroyed === 0) {
      return { done: false, reason: 'no_progress', destroyed, remaining: answer.remaining };
    }
  }
  return { done: false, reason: 'too_many_calls', destroyed };
}

/** What the `agents` stage does to the user's agents once the VMs are gone. */
export interface AgentsStageDeps {
  computers: ComputerEraser;
  /** Archive and `registry.purge_agent` for every agent of the user; runs only after the VMs. */
  purgeAgents(userId: string): Promise<void>;
}

/** The outcome of the `agents` stage as far as it is built: the VM step, then the purge. */
export type AgentsStageResult =
  | { done: true; destroyed: number }
  | { done: false; reason: ComputersNotDone | 'purge_failed'; destroyed: number };

/**
 * Stage 3 order: VMs first, agents second. `purgeAgents` is not called unless the VM step is done
 * (a call answered `remaining = 0`). A failing `purgeAgents` is "not done" too; the stage is
 * replayed and the VM step then finds nothing left.
 * @param deps - the runtime client and the purge.
 * @param userId - the user from the database gate.
 * @returns the outcome; never throws.
 */
export async function runAgentsStage(
  deps: AgentsStageDeps,
  userId: string,
): Promise<AgentsStageResult> {
  const vms = await eraseUserComputersStage(deps.computers, userId);
  if (!vms.done) return { done: false, reason: vms.reason, destroyed: vms.destroyed };
  try {
    await deps.purgeAgents(userId);
  } catch {
    return { done: false, reason: 'purge_failed', destroyed: vms.destroyed };
  }
  return { done: true, destroyed: vms.destroyed };
}

/**
 * The runtime client for the stage: the same mTLS identity (agent-worker) as the computer client,
 * the only identity `EraseUserComputers` accepts.
 * @param options - Computer URL and mTLS material (or an injected transport).
 * @returns a {@link ComputerEraser}.
 */
export function createComputerEraser(options: ComputerClientOptions): ComputerEraser {
  const rpc = createClient(Computer, buildTransport(options));
  return {
    eraseUserComputers: async (userId) => {
      const res = await rpc.eraseUserComputers(
        { userId },
        { timeoutMs: ERASE_COMPUTERS_TIMEOUT_MS },
      );
      return { destroyed: res.destroyed, remaining: res.remaining };
    },
  };
}
