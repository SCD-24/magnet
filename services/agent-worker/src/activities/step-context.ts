import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { ulid } from 'ulid';
import type { GateCache } from '../guard/gate-mode.js';
import { guardNotConfigured } from './guard-availability.js';
import type { ActivityDeps } from './step.js';
import type { ToolContext } from './tools.js';

/**
 * A sub-agent's granted skill keys: on its turn `context.skills` is already limited to them (an
 * unreadable list grants none). Nothing on an ordinary turn, where every listed skill may be read.
 */
function grantedSkills(context: RunAgentStepInput['context']): { grantedSkills?: string[] } {
  if (context.subAgent === undefined) return {};
  return { grantedSkills: (context.skills ?? []).map((s) => s.key) };
}

/**
 * The keys of the step's own skill list and of the skills listed as fitting this task, once each,
 * which a memory search may find; on a sub-agent's turn the list is already its granted one and no
 * skill is listed as fitting. None without a list.
 */
function skillKeys(context: RunAgentStepInput['context']): string[] {
  const skills = [...(context.skills ?? []), ...(context.relevantSkills ?? [])];
  return [...new Set(skills.map((s) => s.key))];
}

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
    ...(deps.retrievalClient === undefined ? {} : { retrievalClient: deps.retrievalClient }),
    newRequestId: deps.newRequestId ?? ulid,
    unattended: input.unattended === true,
    ...grantedSkills(input.context),
    skillKeys: skillKeys(input.context),
    ...{ pool: deps.pool, routines: deps.routinesClient },
    ...(deps.logger === undefined ? {} : { logger: deps.logger }),
  };
}
