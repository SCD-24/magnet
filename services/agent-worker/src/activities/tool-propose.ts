import type { ActionOutcome } from '@magnet/guard-proto';
import type { AgentTool } from '@magnet/runtime-contracts';
import { isComputerTool, isFilesTool } from '../computer/client.js';
import type { GuardClient } from '../guard/client.js';
import { computerRequestId, connectorRequestId } from './request-id.js';
import { destinationOf, normaliseInput, originJson } from './taint.js';
import { isJsonObject } from './builtin-calls.js';
import type { Call, ToolContext } from './tools.js';

function proposalBase(ctx: ToolContext) {
  return {
    ...{ taskId: ctx.taskId, agentId: ctx.agentId, definitionVersion: ctx.definitionVersion },
    ...{ justification: '', unattended: ctx.unattended === true },
  };
}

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
