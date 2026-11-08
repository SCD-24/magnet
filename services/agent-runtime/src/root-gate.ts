import type { AgentTool } from '@magnet/runtime-contracts';
import type { CapLogger } from './agent-message-dropped.js';
import { COMPUTER_SETTINGS_TIMEOUT_MS } from './context-environment.js';
import type { ComputerSettingsClient } from './context-environment.js';

/** Dependencies of the root gate. */
export interface RootGateDeps {
  /** computer-runtime client; unset means the setting cannot be read, so root is not offered. */
  computerRuntime?: Pick<ComputerSettingsClient, 'getComputerSettings'>;
  /** Receives computer.root_disabled warnings. */
  logger?: CapLogger;
}

/** Action suffix of the shell-as-root computer tool. */
const EXEC_ROOT_SUFFIX = ':exec_root';

const isExecRoot = (t: AgentTool): boolean => t.toolRef.endsWith(EXEC_ROOT_SUFFIX);

/** Whether the agent's root_enabled setting is true; false when unreadable, unset or missing. */
async function rootEnabled(
  deps: RootGateDeps,
  ids: { userId: string; agentId: string },
): Promise<boolean> {
  if (deps.computerRuntime === undefined) return false;
  try {
    const s = await deps.computerRuntime.getComputerSettings(ids, {
      timeoutMs: COMPUTER_SETTINGS_TIMEOUT_MS,
    });
    return s.rootEnabled === true;
  } catch {
    return false;
  }
}

/**
 * Drops the exec_root tool unless the agent's root_enabled setting is true (read only when the
 * tools include exec_root). Fails closed: an unreadable setting or missing client hides it.
 * Other computer actions are unaffected.
 */
export async function withoutUnenabledRoot(
  deps: RootGateDeps,
  tools: AgentTool[],
  req: { userId: string; agentId: string },
): Promise<AgentTool[]> {
  if (!tools.some(isExecRoot)) return tools;
  if (await rootEnabled(deps, req)) return tools;
  deps.logger?.warn(
    { event: 'computer.root_disabled', agentId: req.agentId },
    'exec_root not offered: root is not enabled for this agent',
  );
  return tools.filter((t) => !isExecRoot(t));
}
