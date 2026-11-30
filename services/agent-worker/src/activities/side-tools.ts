/**
 * A side question stays out of the thread history and has no side effect, so its step is given
 * only tools that read: an allow-list, so a tool added later is left out until it is a read. A
 * tool the step is not given is also refused when called (the step knows no such tool).
 */
import type { AgentTool, RunAgentStepInput } from '@magnet/runtime-contracts';
import { isComputerTool } from '../computer/client.js';

/** The catalog risk class of an action that only reads. */
const READ_RISK = 'read';
/** Tool id prefix of an MCP tool: its risk class is supplied for a remote server it cannot bind. */
const MCP_TOOL_PREFIX = 'mcp_';

/**
 * True for a tool a side question may call: an action the catalog classes as a read. Built-in
 * tools (agent message, delegate, sub-agent spawn) carry no risk class and are left out. Computer
 * reads are left out too: each one wakes the agent's desktop. So are MCP tools, whose read class
 * is a label on a remote server's tool, not a property the platform enforces.
 * @param tool - a tool offered to the step.
 * @returns true when the side question keeps it.
 */
export function isSideSafeTool(tool: AgentTool): boolean {
  if (tool.risk !== READ_RISK) return false;
  if (isComputerTool(tool.toolRef)) return false;
  return !tool.toolId.startsWith(MCP_TOOL_PREFIX);
}

/**
 * The input a step runs with: unchanged, except that a side question keeps only the tools that
 * read (see {@link isSideSafeTool}) and loses its delegation targets.
 * @param input - the step input.
 * @returns the input to run.
 */
export function sideSafeInput(input: RunAgentStepInput): RunAgentStepInput {
  if (input.side !== true) return input;
  const context = { ...input.context };
  delete context.delegation;
  const tools = input.tools.filter(isSideSafeTool);
  return { ...input, context, tools };
}
