import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';
import type { GateCache } from '../guard/gate-mode.js';
import { guardNotConfigured } from './guard-availability.js';
import type { ActivityDeps } from './step.js';
import type { ToolContext } from './tools.js';

/**
 * The tool executor's context for one step attempt.
 * @param deps - worker activity dependencies.
 * @param input - the step input.
 * @param gate - the gate-mode cache.
 * @returns the context.
 */
export function toolContext(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  gate: GateCache,
): ToolContext {
  const guardFor = deps.guardClientFor ?? guardNotConfigured;
  return {
    ...{ taskId: input.taskId, userId: input.userId, agentId: input.agentId },
    threadId: input.threadId,
    roomPostMaxPerTask: deps.roomPostMaxPerTask,
    definitionVersion: input.definitionVersion,
    tools: input.tools,
    guardFor,
    gateEnforced: () => gate(input.agentId, () => guardFor(input.agentId).getGateMode()),
    ...(deps.computerClient === undefined ? {} : { computer: deps.computerClient }),
    ...(deps.brainClient === undefined ? {} : { brainClient: deps.brainClient }),
    newRequestId: deps.newRequestId ?? ulid,
    unattended: input.unattended === true,
    ...{ pool: deps.pool, routines: deps.routinesClient },
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
  };
}
