import type { Client } from '@connectrpc/connect';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import type { Agents, ModelGateway } from '@magnet/guard-proto';
import type pg from 'pg';
import { ulid } from 'ulid';
import type { GenerateRequest as WorkerGenerateRequest } from '../../../../services/agent-worker/src/activities/step.js';
import { createActivities } from '../../../../services/agent-worker/src/activities/step.js';

export interface StepRun {
  kind: string;
  result: StepResult | undefined;
  taskId: string;
  threadId: string;
  request: WorkerGenerateRequest | undefined;
  error: unknown;
}

export interface StepOptions {
  agentId?: string;
  modelClass?: string;
  model?: { provider: string; id: string };
  taskId?: string;
  userText?: string;
  instructions?: string;
  tools?: AgentTool[];
  resume?: RunAgentStepInput['resume'];
}

export interface StepDeps {
  workerPool: pg.Pool;
  registry: { agents: Client<typeof Agents> };
  gateway: { models: Client<typeof ModelGateway> };
}

export interface StepUser {
  userId: string;
  agentId: string | null;
}

export async function runStep(
  p: StepDeps,
  user: StepUser,
  step: StepOptions = {},
): Promise<StepRun> {
  const agentId = step.agentId ?? user.agentId;
  if (agentId === null) throw new Error('user has no agent');
  const out: StepRun = {
    kind: '',
    result: undefined,
    taskId: ulid(),
    threadId: ulid(),
    request: undefined,
    error: undefined,
  };
  const acts = createActivities({
    pool: p.workerPool,
    model: {
      generate: (req) => {
        out.request = req;
        return p.gateway.models.generate(req) as never;
      },
    },
  });
  const agent = await p.registry.agents.getAgent({ userId: user.userId, agentId });
  const pinned =
    agent.modelProvider !== '' && agent.modelId !== ''
      ? { provider: agent.modelProvider, id: agent.modelId }
      : undefined;
  const model = step.model ?? pinned;
  const input: RunAgentStepInput = {
    taskId: step.taskId ?? out.taskId,
    userId: user.userId,
    agentId,
    threadId: out.threadId,
    userText: step.userText ?? 'hello e2e',
    instructions: step.instructions ?? 'You are helpful.',
    modelClass: step.modelClass ?? (agent.modelClass === '' ? 'coordinator' : agent.modelClass),
    context: { turns: [], memoryItems: [] },
    tools: step.tools ?? [],
    definitionVersion: agent.definitionVersion === '' ? '1' : agent.definitionVersion,
    ...(model === undefined ? {} : { model }),
    ...(step.resume === undefined ? {} : { resume: step.resume }),
  };
  out.taskId = input.taskId;
  try {
    out.result = await acts.runAgentStep(input);
    out.kind = out.result.kind;
  } catch (err) {
    out.error = err;
  }
  return out;
}
