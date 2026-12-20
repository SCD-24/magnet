import type { RuntimeActivities, TaskWorkflowInput } from '@magnet/runtime-contracts';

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
