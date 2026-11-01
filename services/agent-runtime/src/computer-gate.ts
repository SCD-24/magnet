import type { AgentTool } from '@magnet/runtime-contracts';
import type { RuntimeActivityDeps } from './activities.js';

/** Tool references the Computer Runtime executes. */
export const COMPUTER_TOOL_PREFIX = 'computer@';
/** Tool references the Computer Runtime executes on the agent's own shared folder. */
const FILES_TOOL_PREFIX = 'files@';

/** Drops the tools of one runtime-executed family; warns once per task when it dropped any. */
function withoutFamily(
  deps: RuntimeActivityDeps,
  tools: AgentTool[],
  family: { prefix: string; event: string; message: string; agentId: string },
): AgentTool[] {
  const kept = tools.filter((t) => !t.toolRef.startsWith(family.prefix));
  if (kept.length < tools.length) {
    deps.logger?.warn(
      { event: family.event, agentId: family.agentId, filtered: tools.length - kept.length },
      family.message,
    );
  }
  return kept;
}

/**
 * Drops computer tools unless the Computer Runtime drives VMs, and files tools unless the
 * Computer Runtime is configured; warns once per task for each family dropped.
 */
export function withoutDisabledComputer(
  deps: RuntimeActivityDeps,
  tools: AgentTool[],
  agentId: string,
): AgentTool[] {
  const noComputer =
    deps.computerConfigured === true
      ? tools
      : withoutFamily(deps, tools, {
          prefix: COMPUTER_TOOL_PREFIX,
          event: 'computer.disabled',
          message: 'computer tools not offered: COMPUTER_URL or COMPUTER_VMS_AVAILABLE is not set',
          agentId,
        });
  if (deps.filesConfigured === true) return noComputer;
  return withoutFamily(deps, noComputer, {
    prefix: FILES_TOOL_PREFIX,
    event: 'files.disabled',
    message: 'files tools not offered: COMPUTER_URL is not set',
    agentId,
  });
}
