import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionKind, ActionOutcome } from '@magnet/guard-proto';
import {
  canonicalize,
  SPAWN_SUBAGENT_ACTION_KIND,
  SPAWN_SUBAGENT_TOOL_REF,
} from '@magnet/runtime-contracts';
import type {
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  SpawnToolInput,
} from '@magnet/runtime-contracts';
import { noteGuardFailure } from './guard-error.js';
import { activeVersionOf } from './routing.js';
import { checks } from './sub-agent-checks.js';
import { insertSubAgent } from './sub-agent-insert.js';
import { canonicalTools, rejected, sha256 } from './sub-agent-types.js';
import type { SubAgentDeps } from './sub-agent-types.js';

export type { CeilingTool, SubAgentDeps, SubAgentLimits } from './sub-agent-types.js';

/**
 * Guard arguments: hashes and grants in canonical JSON (RFC 8785), which the Guard requires byte
 * for byte; a granted tool is an object, so its keys are ordered by the canonicalizer and not by
 * hand. The brief never leaves.
 * @param call - the validated spawn input.
 * @returns the bytes proposed to the Guard.
 */
export function guardArguments(call: SpawnToolInput): Uint8Array {
  const args = {
    brief_sha256: sha256(call.brief),
    isolation: call.isolation ?? null,
    name_sha256: sha256(call.name),
    skills: [...call.skills].sort(),
    tools: canonicalTools(call.tools),
  };
  return canonicalize(args);
}

function verdictOf(out: ActionOutcome): PrepareSubAgentResult | undefined {
  if (out.outcome === Outcome.ALLOW) return undefined;
  if (out.outcome === Outcome.ASK) {
    return out.approvalId === ''
      ? rejected('approval unavailable')
      : { status: 'awaiting_approval', approvalId: out.approvalId };
  }
  const name = Outcome[out.outcome] ?? 'UNKNOWN';
  return rejected(`sub-agent not permitted (${name}): ${out.reason}`);
}

async function askGuard(
  deps: SubAgentDeps,
  input: PrepareSubAgentInput,
  call: SpawnToolInput,
): Promise<PrepareSubAgentResult | undefined> {
  const out = await deps.guard
    .proposeAction({
      requestId: input.requestId,
      taskId: input.taskId,
      agentId: input.parentAgentId,
      definitionVersion: input.definitionVersion,
      // The generated stubs may not carry SPAWN_SUBAGENT yet; the wire value is 8.
      kind: SPAWN_SUBAGENT_ACTION_KIND as ActionKind,
      toolRef: SPAWN_SUBAGENT_TOOL_REF,
      arguments: guardArguments(call),
      destination: `agent:${input.parentAgentId}`,
      credentialHandle: '',
      taint: input.taint ?? [],
      justification: '',
    })
    .catch((error: unknown) => {
      noteGuardFailure(error, deps.alerts, { requestId: input.requestId });
      throw error;
    });
  return verdictOf(out);
}

/**
 * Build the prepareSubAgent activity: validate the model input, refuse isolation (not available
 * yet), an unknown task, a room, a spawn past the depth limit and tools or skills outside the
 * parent's current grants; ask the Guard (SPAWN_SUBAGENT, hashes only) under the stable request
 * id; then in one transaction under a per-root advisory lock re-check the root task's total and
 * running counts (refusing, never queueing, at either limit) and insert the child task and the
 * sub-agent row. Retries with the same request id return the same sub-agent, whatever the
 * counts. The child workflow is started by the parent's workflow.
 * @param deps - pool, registry, Guard client, id generator and limits.
 */
export function prepareSubAgent(
  deps: SubAgentDeps,
): (input: PrepareSubAgentInput) => Promise<PrepareSubAgentResult> {
  return async (input) => {
    const checked = await checks(deps, input);
    if ('status' in checked) return checked;
    const refused = await askGuard(deps, input, checked.call);
    if (refused !== undefined) return refused;
    const version = await activeVersionOf(deps, input.userId, input.parentAgentId);
    return withUserContext(deps.pool, input.userId, (c) =>
      insertSubAgent(c, deps, { input, call: checked.call, parent: checked.parent, version }),
    );
  };
}
