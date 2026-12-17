import type { RuntimeActivities, TaskWorkflowInput } from '@magnet/runtime-contracts';

/** Step input from the task and its built context; `model` only when the definition pins one. */
export function toStepInput(
  input: TaskWorkflowInput,
  built: Awaited<ReturnType<RuntimeActivities['buildContext']>>,
) {
  const { taskId, userId, ownerAgentId, threadId, userText } = input;
  const { instructions, modelClass, context, tools, definitionVersion, model, effort } = built;
  return {
    ...{ taskId, userId, agentId: ownerAgentId, threadId, userText },
    ...{ instructions, modelClass, context, tools, definitionVersion },
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(input.side === true ? { side: true } : {}),
    ...(input.unattended === true ? { unattended: true } : {}),
    // Taint inherited from the agent turn that woke this task: kept for the whole run.
    ...(input.taint === undefined || input.taint.length === 0 ? {} : { taint: input.taint }),
    ...(input.taintComplete === true ? { taintComplete: true } : {}),
    ...(input.origin === undefined ? {} : { origin: input.origin }),
    ...(input.attachments === undefined || input.attachments.length === 0
      ? {}
      : { attachments: input.attachments }),
    ...(input.alsoNamed === undefined || input.alsoNamed.length === 0
      ? {}
      : { alsoNamed: input.alsoNamed }),
  };
}
