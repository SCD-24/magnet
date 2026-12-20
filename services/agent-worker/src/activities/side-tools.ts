import type { AgentTool, RunAgentStepInput } from '@magnet/runtime-contracts';
import { isComputerTool } from '../computer/client.js';

const READ_RISK = 'read';
const MCP_TOOL_PREFIX = 'mcp_';

export function isSideSafeTool(tool: AgentTool): boolean {
  if (tool.risk !== READ_RISK) return false;
  if (isComputerTool(tool.toolRef)) return false;
  return !tool.toolId.startsWith(MCP_TOOL_PREFIX);
}

export function sideSafeInput(input: RunAgentStepInput): RunAgentStepInput {
  if (input.side !== true) return input;
  const context = { ...input.context };
  delete context.delegation;
  const tools = input.tools.filter(isSideSafeTool);
  return { ...input, context, tools };
}
