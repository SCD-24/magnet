/**
 * The call site of stage 3 (`agents`, docs/architecture/account-erasure-worker.md §3 and §4 "Stage
 * 3, the VMs", #171): the one place where `runAgentsStage` is given its real parts, the computer
 * runtime client and the purge, so the stage table of the erasure worker has a single function to
 * register.
 *
 * NOT reachable in production yet: no worker loop, claim or gate (§3, #1430) calls it, so no
 * running process destroys a VM for an account erasure. The docs that say account erasure does not
 * delete VM files stay true until that loop exists and calls this.
 */
import { createComputerEraser, runAgentsStage } from './erase-user-computers.js';
import type { AgentsStageResult, ComputerEraser } from './erase-user-computers.js';
import type { ComputerClientOptions } from './client.js';

/** The `stage` value stored once the `agents` stage is complete (design §3, row 3). */
export const AGENTS_STAGE_DONE = 'agents_done';

/** What the stage needs besides the runtime client. */
export interface AgentsStageOptions {
  /** The runtime client, from {@link createComputerEraser} in production; a fake in tests. */
  computers: ComputerEraser;
  /** Archive and `registry.purge_agent` for the user's agents; runs only after the VMs are gone. */
  purgeAgents(userId: string): Promise<void>;
}

/** The stage function the worker loop runs with the user id its gate returned. */
export type AgentsStage = (userId: string) => Promise<AgentsStageResult>;

/**
 * Builds the `agents` stage: the VM step (`EraseUserComputers` until `remaining = 0`) first,
 * `purgeAgents` second (infosec M1 on WP-4b: the order is a rule).
 * @param options - the runtime client and the purge.
 * @returns the stage function; it never throws.
 */
export function createAgentsStage(options: AgentsStageOptions): AgentsStage {
  return (userId) => runAgentsStage(options, userId);
}

/**
 * The stage wired to the real runtime client (the same mTLS identity as the computer client, the
 * only one `EraseUserComputers` accepts).
 * @param client - Computer URL and mTLS material.
 * @param purgeAgents - archive and `registry.purge_agent`.
 * @returns the stage function.
 */
export function createAgentsStageFor(
  client: ComputerClientOptions,
  purgeAgents: (userId: string) => Promise<void>,
): AgentsStage {
  return createAgentsStage({ computers: createComputerEraser(client), purgeAgents });
}
