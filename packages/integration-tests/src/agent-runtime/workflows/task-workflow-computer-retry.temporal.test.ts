/*
 * At-most-once computer actions across Temporal activity retries (issue #264): the real taskWorkflow
 * and the real agent-worker `createActivities`, with a Guard stub that keeps decisions by request id
 * and a Computer Runtime stub that executes a request id once and replays its record afterwards.
 */
import { fileURLToPath } from 'node:url';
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
import type {
  GenerateRequest,
  GenerateResult,
} from '../../../../../services/agent-worker/src/activities/step.js';
import type {
  ComputerClient,
  ExecuteInput,
} from '../../../../../services/agent-worker/src/computer/client.js';
import type { ProposeInput } from '../../../../../services/agent-worker/src/guard/client.js';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
  timeSkippingOptions,
} from '../../../../../services/agent-runtime/src/__fixtures__/temporal.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SUMMARY = 'clicked at 10,20';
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

const useClick: GenerateResult = {
  text: '',
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'tool_use',
  blocks: [
    {
      block: { case: 'toolUse', value: { id: 'u0', name: 'computer_click', inputJson: '{"a":1}' } },
    },
  ],
};
const done: GenerateResult = {
  text: 'done',
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'end_turn',
};

interface Rig {
  guardCalls: ProposeInput[];
  decisions: Map<string, string>;
  /** Times the stub desktop really performed an action, per request id. */
  performed: Map<string, number>;
  executeCalls: ExecuteInput[];
  requests: GenerateRequest[];
  run(opts: { failAfterStep: boolean; failSecondModelCall: boolean }): Promise<unknown>;
  close(): Promise<void>;
}

async function startRig(): Promise<Rig> {
  const testing = await import('@temporalio/testing');
  const workerMod = await import('@temporalio/worker');
  const env = await testing.TestWorkflowEnvironment.createTimeSkipping(timeSkippingOptions());
  const guardCalls: ProposeInput[] = [];
  const decisions = new Map<string, string>();
  const performed = new Map<string, number>();
  const executeCalls: ExecuteInput[] = [];
  const requests: GenerateRequest[] = [];
  let failAfterStep = false;
  let failSecondModelCall = false;
  let attempts = 0;
  let modelCalls = 0;

  const computer: ComputerClient = {
    executeComputerAction: (i) => {
      executeCalls.push(i);
      const seen = performed.get(i.requestId) ?? 0;
      if (seen === 0) performed.set(i.requestId, 1);
      return Promise.resolve({
        status: 'ok',
        result: new TextEncoder().encode(SUMMARY),
        alreadyExecuted: seen > 0,
      });
    },
    executeFileAction: () => Promise.reject(new Error('unexpected executeFileAction')),
  };
  const acts = createActivities({
    pool: fakePool().pool,
    computerClient: computer,
    // These tests model a loss inside a round, before any checkpoint of it exists (#270 covers
    // the checkpointed path in task-workflow-checkpoint.test.ts).
    checkpoint: () => undefined,
    model: {
      generate: (req) => {
        requests.push(structuredClone(req));
        modelCalls += 1;
        if (failSecondModelCall && modelCalls === 2) return Promise.reject(new Error('model down'));
        return Promise.resolve(modelCalls % 2 === 1 ? useClick : done);
      },
    },
    guardClientFor: () => ({
      closeSecretWindows: () => Promise.resolve(0),
      getGateMode: () => Promise.resolve('off'),
      proposeAction: (i) => {
        guardCalls.push(i);
        const key = i.requestId ?? '';
        if (!decisions.has(key)) decisions.set(key, `dec${String(decisions.size + 1)}`);
        return Promise.resolve({
          outcome: Outcome.ALLOW,
          approvalId: '',
          reason: '',
          decisionId: decisions.get(key),
          result: new TextEncoder().encode('guard result'),
        } as unknown as ActionOutcome);
      },
    }),
  });
  const workerActs: WorkerActivities = {
    runAgentStep: async (input: RunAgentStepInput) => {
      attempts += 1;
      const out = await acts.runAgentStep(input);
      // A failure outside `guarded`: the work finished, then the activity attempt is lost.
      if (failAfterStep && attempts === 1) throw new Error('worker lost after the step');
      return out;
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
    guardCalls,
    decisions,
    performed,
    executeCalls,
    requests,
    run: (opts) => {
      failAfterStep = opts.failAfterStep;
      failSecondModelCall = opts.failSecondModelCall;
      runs += 1;
      return env.workflowClient.execute('taskWorkflow', {
        taskQueue: AGENT_RUNTIME_QUEUE,
        workflowId: `wf-computer-retry-${String(runs)}`,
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
      w1.shutdown();
      w2.shutdown();
      await running;
      await env.teardown();
    },
  };
}

describe.skipIf(!temporalEnabled)('computer actions across activity retries', () => {
  let rig: Rig | undefined;
  afterEach(async () => {
    await rig?.close();
    rig = undefined;
  }, SERVER_TIMEOUT_MS);

  it(
    'performs the action once and reports it done when the activity is retried after it ran',
    async () => {
      rig = await startRig();
      const result = await rig.run({ failAfterStep: true, failSecondModelCall: false });
      expect(result).toEqual({ replyEventId: expect.any(String) as unknown });
      // Two attempts proposed the same tool use under one request id and shared one decision.
      expect(rig.guardCalls).toHaveLength(2);
      expect(new Set(rig.guardCalls.map((c) => c.requestId)).size).toBe(1);
      expect(rig.decisions.size).toBe(1);
      expect(new Set(rig.executeCalls.map((c) => c.decisionId)).size).toBe(1);
      // The desktop acted once; the retry only replayed the record.
      expect([...rig.performed.values()]).toEqual([1]);
      // Both attempts handed the model the recorded outcome as a successful tool result.
      for (const req of rig.requests.filter((r) => r.messages.length > 1)) {
        const block = req.messages.at(-1)?.blocks?.[0]?.block.value as {
          content: string;
          isError: boolean;
        };
        expect(block.isError).toBe(false);
        expect(block.content).toContain(SUMMARY);
      }
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'does not retry the activity at all when it fails inside the guarded section after the action ran',
    async () => {
      rig = await startRig();
      await expect(rig.run({ failAfterStep: false, failSecondModelCall: true })).rejects.toThrow();
      expect(rig.guardCalls).toHaveLength(1);
      expect(rig.executeCalls).toHaveLength(1);
      expect([...rig.performed.values()]).toEqual([1]);
    },
    SERVER_TIMEOUT_MS,
  );
});
