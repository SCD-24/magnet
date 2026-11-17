/**
 * How the worker asks the Guard about one tool call: the proposal it sends, and the request id it
 * sends it under. The id is deterministic for computer, files and connector tools, so a retried
 * step re-derives the id the Guard already recorded.
 */
import type { ActionOutcome } from '@magnet/guard-proto';
import type { AgentTool } from '@magnet/runtime-contracts';
import { isComputerTool, isFilesTool } from '../computer/client.js';
import type { GuardClient } from '../guard/client.js';
import { computerRequestId, connectorRequestId } from './request-id.js';
import { destinationOf, normaliseInput, originJson } from './taint.js';
import { isJsonObject } from './builtin-calls.js';
import type { Call, ToolContext } from './tools.js';

/** Fields of every Guard proposal that come from the step, not the tool use. */
function proposalBase(ctx: ToolContext) {
  return {
    ...{ taskId: ctx.taskId, agentId: ctx.agentId, definitionVersion: ctx.definitionVersion },
    ...{ justification: '', unattended: ctx.unattended === true },
  };
}

/**
 * Propose one tool use to the Guard under the given request id.
 * @param ctx - step context.
 * @param guard - the Guard client of the agent.
 * @param call - the tool use, already normalised.
 * @param tool - the tool the use names.
 * @param requestId - request id the proposal is sent under.
 * @returns the Guard's decision.
 */
export function proposeToGuard(
  ctx: ToolContext,
  guard: GuardClient,
  call: Call,
  tool: AgentTool,
  requestId: string,
): Promise<ActionOutcome> {
  const destination = destinationOf(tool, call.input as { [key: string]: unknown }) ?? '';
  return guard.proposeAction({
    ...proposalBase(ctx),
    requestId,
    toolRef: tool.toolRef,
    arguments: call.input,
    destination,
    credentialHandle: tool.credentialHandle,
    taint: ctx.taint ?? [],
    originJson: originJson(ctx.origin),
  });
}

/**
 * Request id of a tool use: deterministic per task, round, ordinal and action for computer, files
 * and connector tools, so a retried step re-derives the id the Guard already recorded. Fresh for
 * unknown tools and non-object input. Connector ids hash the destination the Guard hashes.
 * @param ctx - step context.
 * @param call - the tool use.
 * @param ordinal - position of the use within its batch.
 * @returns the request id to propose under.
 */
export function requestIdFor(ctx: ToolContext, call: Call, ordinal: number): string {
  const tool = ctx.tools.find((t) => t.modelName === call.modelName);
  if (tool === undefined || !isJsonObject(call.input)) return ctx.newRequestId();
  const runtimeTool = isComputerTool(tool.toolRef) || isFilesTool(tool.toolRef);
  const input = runtimeTool ? call.input : normaliseInput(tool, call.input);
  const parts = {
    taskId: ctx.taskId,
    round: ctx.round ?? 0,
    ordinal,
    toolRef: tool.toolRef,
    arguments: input,
    destination: runtimeTool ? tool.destination : (destinationOf(tool, input) ?? ''),
    credentialHandle: tool.credentialHandle,
  };
  return runtimeTool ? computerRequestId(parts) : connectorRequestId(parts);
}
