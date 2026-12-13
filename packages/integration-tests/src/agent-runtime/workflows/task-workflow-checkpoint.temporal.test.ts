/*
 * Round checkpoints across Temporal activity retries (issue #270): the real taskWorkflow and the
 * real agent-worker `createActivities`, with a stub model gateway and a stub desktop that count
 * their calls. A step that fails in round 3 resumes after round 2 on the retry.
 */
import { fileURLToPath } from 'node:url';
import { Code, ConnectError } from '@connectrpc/connect';
import type { ActionOutcome } from '@magnet/guard-proto';
import { Outcome } from '@magnet/guard-proto';
import {
  AGENT_RUNTIME_QUEUE,
  AGENT_WORKER_QUEUE,
  type AgentTool,
  type RunAgentStepInput,
  type WorkerActivities,
} from '@magnet/runtime-contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { fakePool } from '../../../../../services/agent-worker/src/activities/step-harness.js';
import { createActivities } from '../../../../../services/agent-worker/src/activities/step.js';
import type { GenerateResult } from '../../../../../services/agent-worker/src/activities/step.js';
import type {
  ComputerClient,
  ExecuteInput,
} from '../../../../../services/agent-worker/src/computer/client.js';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
  timeSkippingOptions,
} from '../../../../../services/agent-runtime/src/__fixtures__/temporal.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const CLICK: AgentTool = {
  modelName: 'computer_click',
  toolRef: 'computer@1:click',
  toolId: 'c',
  version: 1,
  action: 'click',
  description: 'clicks',
  inputSchema: { type: 'object' },
  destination: 'desktop',
  credentialHandle: 'cred',
};
const useClick = (id: string): GenerateResult => ({
  text: '',
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'tool_use',
  blocks: [{ block: { case: 'toolUse', value: { id, name: 'computer_click', inputJson: '{}' } } }],
});
const done: GenerateResult = {
  text: 'done',
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'end_turn',
};

interface Rig {
  modelCalls: number[];
  executeCalls: ExecuteInput[];
  attempts: number[];
  run(opts: { failRound?: number; silentFirstAttempt?: boolean }): Promise<unknown>;
  close(): Promise<void>;
}

async function startRig(): Promise<Rig> {
  const testing = await import('@temporalio/testing');
  const workerMod = await import('@temporalio/worker');
  const env = await testing.TestWorkflowEnvironment.createTimeSkipping(timeSkippingOptions());
  const modelCalls: number[] = [];
  const executeCalls: ExecuteInput[] = [];
  const attempts: number[] = [];
  const release: (() => void)[] = [];
  let failRound: number | undefined;
  let silentFirstAttempt = false;
  let failed = false;

  const computer: ComputerClient = {
    executeComputerAction: (i) => {
      executeCalls.push(i);
      return Promise.resolve({
        status: 'ok',
        result: new TextEncoder().encode('clicked'),
        alreadyExecuted: false,
      });
    },
    executeFileAction: () => Promise.reject(new Error('unexpected executeFileAction')),
  };
  const acts = createActivities({
    pool: fakePool().pool,
    computerClient: computer,
    model: {
      generate: (req) => {
        modelCalls.push(modelCalls.length + 1);
        if (failRound === modelCalls.length && !failed) {
          failed = true;
          return Promise.reject(new ConnectError('gateway down', Code.Unavailable));
        }
        // The question, then an assistant and a tool-result message per finished round.
        const finished = (req.messages.length - 1) / 2;
        return Promise.resolve(finished < 2 ? useClick(`u${String(finished + 1)}`) : done);
      },
    },
    guardClientFor: () => ({
      closeSecretWindows: () => Promise.resolve(0),
      getGateMode: () => Promise.resolve('off'),
      proposeAction: () =>
        Promise.resolve({
          outcome: Outcome.ALLOW,
          approvalId: '',
          reason: '',
          decisionId: 'dec',
          result: new TextEncoder().encode('guard result'),
        } as unknown as ActionOutcome),
    }),
  });
  const workerActs: WorkerActivities = {
    runAgentStep: async (input: RunAgentStepInput) => {
      attempts.push(attempts.length + 1);
      if (silentFirstAttempt && attempts.length === 1) {
        // A worker that stops heartbeating: the attempt never finishes on its own.
        await new Promise<void>((resolve) => release.push(resolve));
        throw new Error('worker lost');
      }
      return acts.runAgentStep(input);
    },
  };
  const runtimeActs = {
    sendAgentMessage: () => Promise.resolve({ status: 'sent', messageId: 'M', duplicate: false }),
    setTaskStatus: () => Promise.resolve(),
    buildContext: () =>
      Promise.resolve({
        context: { turns: [], memoryItems: [] },
        instructions: 'i',
        modelClass: 'triage',
        tools: [CLICK],
        definitionVersion: '1',
        model: { provider: 'openai', id: 'gpt-x' },
      }),
    appendTaskEvent: () => Promise.resolve({ eventId: 'EV' }),
    mustWaitForTurn: () => Promise.resolve(false),
  };
  const workflowsPath = fileURLToPath(
    new URL(
      '../../../../../services/agent-runtime/src/workflows/task-workflow.ts',
      import.meta.url,
    ),
  );
  const mk = (
    taskQueue: string,
    activities: object,
  ): Promise<{ run(): Promise<void>; shutdown(): void }> =>
    workerMod.Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath,
      activities,
    });
  const [w1, w2] = await Promise.all([
    mk(AGENT_RUNTIME_QUEUE, runtimeActs),
    mk(AGENT_WORKER_QUEUE, workerActs),
  ]);
  const running = Promise.all([w1.run(), w2.run()]);
  let runs = 0;
  return {
    modelCalls,
    executeCalls,
    attempts,
    run: (opts) => {
      failRound = opts.failRound;
      silentFirstAttempt = opts.silentFirstAttempt ?? false;
      runs += 1;
      return env.workflowClient.execute('taskWorkflow', {
        taskQueue: AGENT_RUNTIME_QUEUE,
        workflowId: `wf-checkpoint-${String(runs)}`,
        args: [
          {
            taskId: ID,
            userId: ID,
            ownerAgentId: ID,
            threadId: ID,
            sourceEventId: ID,
            mode: 'normal',
            userText: 'click it',
          },
        ],
      });
    },
    close: async () => {
      for (const r of release) r();
      w1.shutdown();
      w2.shutdown();
      await running;
      await env.teardown();
    },
  };
}

describe.skipIf(!temporalEnabled)('step checkpoints across activity retries', () => {
  let rig: Rig | undefined;
  afterEach(async () => {
    await rig?.close();
    rig = undefined;
  }, SERVER_TIMEOUT_MS);

  it(
    'resumes after the completed rounds: 4 gateway calls, not 5, when round 3 fails once',
    async () => {
      rig = await startRig();
      const result = await rig.run({ failRound: 3 });
      expect(result).toEqual({ replyEventId: expect.any(String) as unknown });
      // Calls 1 and 2 answered, call 3 failed, and its retry is the only call made again.
      expect(rig.modelCalls).toHaveLength(4);
      expect(rig.attempts).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'does not run the computer tool of a checkpointed round again',
    async () => {
      rig = await startRig();
      await rig.run({ failRound: 3 });
      // The actions of rounds 1 and 2 ran once; the retry did not run them again.
      expect(rig.executeCalls).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'retries a worker that stops heartbeating within the heartbeat timeout',
    async () => {
      rig = await startRig();
      const result = await rig.run({ silentFirstAttempt: true });
      expect(result).toEqual({ replyEventId: expect.any(String) as unknown });
      expect(rig.attempts).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );
});
