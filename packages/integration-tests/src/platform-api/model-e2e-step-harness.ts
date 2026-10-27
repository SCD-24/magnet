/**
 * Agent-step driver of the model-selection end-to-end harness: runs agent-worker's real
 * `runAgentStep` against the real model-gateway on a pool running as `agent_worker_writer`.
 */
import type { Client } from '@connectrpc/connect';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import type { Agents, ModelGateway } from '@magnet/guard-proto';
import type pg from 'pg';
import { ulid } from 'ulid';
import type { GenerateRequest as WorkerGenerateRequest } from '../../../../services/agent-worker/src/activities/step.js';
import { createActivities } from '../../../../services/agent-worker/src/activities/step.js';

/** Result of `E2E.runStep`. */
export interface StepRun {
  kind: string;
  /** The step's result (a suspension carries the state to resume with), when it did not fail. */
  result: StepResult | undefined;
  /** The thread/task ids used. */
  taskId: string;
  threadId: string;
  /** The request the worker sent to the gateway (provider/model pin, task class). */
  request: WorkerGenerateRequest | undefined;
  /** Rejection of the step (ConnectError / ApplicationFailure), when it failed. */
  error: unknown;
}

/** Options of `E2E.runStep`. */
export interface StepOptions {
  agentId?: string;
  /** `triage` selects the cheap list, anything else the frontier list. */
  modelClass?: string;
  /** Override of the model pin; default is the agent's active definition pin. */
  model?: { provider: string; id: string };
  /** Reuse a task id (duplicate delivery); default a fresh ULID. */
  taskId?: string;
  userText?: string;
  instructions?: string;
  /** Tools offered to the model (default none). */
  tools?: AgentTool[];
  /** Resume a suspended step with this state (pass the same `taskId`). */
  resume?: RunAgentStepInput['resume'];
}

/** What {@link runStep} needs from the harness. */
export interface StepDeps {
  /** Pool running as `agent_worker_writer`. */
  workerPool: pg.Pool;
  registry: { agents: Client<typeof Agents> };
  gateway: { models: Client<typeof ModelGateway> };
}

/** The signed-in user a step runs for. */
export interface StepUser {
  userId: string;
  agentId: string | null;
}

/**
 * Drive one agent step like agent-worker does.
 * @param p - pools and clients of the harness.
 * @param user - the signed-in user.
 * @param step - step options.
 * @returns what the step did.
 */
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
  // Like the runtime, take the model pin and class from the agent's active definition.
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
