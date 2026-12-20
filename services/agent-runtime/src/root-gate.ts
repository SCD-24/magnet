import type { AgentTool } from '@magnet/runtime-contracts';
import type { CapLogger } from './agent-message-dropped.js';
import { COMPUTER_SETTINGS_TIMEOUT_MS } from './context-environment.js';
import type { ComputerSettingsClient } from './context-environment.js';

export interface RootGateDeps {
  computerRuntime?: Pick<ComputerSettingsClient, 'getComputerSettings'>;
  logger?: CapLogger;
}

const EXEC_ROOT_SUFFIX = ':exec_root';

const isExecRoot = (t: AgentTool): boolean => t.toolRef.endsWith(EXEC_ROOT_SUFFIX);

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
