import { fileURLToPath } from 'node:url';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import {
  AGENT_RUNTIME_QUEUE,
  AGENT_WORKER_QUEUE,
  APPROVAL_RESOLVED_SIGNAL,
  workflowIdFor,
} from '@magnet/runtime-contracts';
import type {
  RunAgentStepInput,
  SendAgentMessageInput,
  SendAgentMessageResult,
  WorkerActivities,
} from '@magnet/runtime-contracts';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import type { Worker } from '@temporalio/worker';
import { ulid } from 'ulid';
import type { MessageProposal } from './agent-message.js';
import { timeSkippingOptions } from './__fixtures__/temporal.js';
import type { ChannelTaskInput } from './delivery-types.js';
import type { WorkflowStarter } from './routing.js';
import { repliesWith } from './agent-message-e2e-steps-harness.js';
import type { StepScript } from './agent-message-e2e-steps-harness.js';
import type { Subscriber } from './subscriber.js';

export interface WaitForOptions {
  timeoutMs?: number;
  intervalMs?: number;
  what?: string;
}

export async function waitFor<T>(
  probe: () => Promise<T | false | undefined | null> | T | false | undefined | null,
  opts: WaitForOptions = {},
): Promise<T> {
  const { timeoutMs = 20_000, intervalMs = 50, what = 'condition' } = opts;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export async function drainUntilStable(
  subscribers: readonly Subscriber[],
  fingerprint: () => Promise<string>,
  maxPasses = 20,
): Promise<number> {
  let before = await fingerprint();
  for (let pass = 1; pass <= maxPasses; pass += 1) {
    await Promise.all(subscribers.map((s) => s.drain()));
    const after = await fingerprint();
    if (after === before) return pass;
    before = after;
  }
  throw new Error(`subscribers did not settle after ${maxPasses} passes`);
}

export type GuardDecision = 'allow' | 'ask' | 'deny';

export interface GuardStubOptions {
  decide?: (req: MessageProposal) => GuardDecision;
}

export interface GuardStub {
  proposeAction(req: MessageProposal): Promise<ActionOutcome>;
  readonly calls: MessageProposal[];
  readonly callCount: number;
  readonly asked: string[];
  approve(approvalId: string): void;
  reset(): void;
}

export const approvalIdFor = (requestId: string): string => `approval-${requestId}`;

const outcome = (o: Outcome, approvalId = '', reason = ''): ActionOutcome =>
  ({ outcome: o, approvalId, reason }) as ActionOutcome;

export function createGuardStub(options: GuardStubOptions = {}): GuardStub {
  const calls: MessageProposal[] = [];
  const asked: string[] = [];
  const approved = new Set<string>();
  const decide = options.decide ?? ((): GuardDecision => 'allow');
  return {
    calls,
    asked,
    get callCount() {
      return calls.length;
    },
    proposeAction(req) {
      calls.push(req);
      const decision = decide(req);
      if (decision === 'deny') return Promise.resolve(outcome(Outcome.DENY, '', 'denied by stub'));
      if (decision === 'allow') return Promise.resolve(outcome(Outcome.ALLOW));
      const id = approvalIdFor(req.requestId);
      if (approved.has(id)) return Promise.resolve(outcome(Outcome.ALLOW));
      if (!asked.includes(id)) asked.push(id);
      return Promise.resolve(outcome(Outcome.ASK, id));
    },
    approve: (id) => void approved.add(id),
    reset() {
      calls.length = 0;
      asked.length = 0;
      approved.clear();
    },
  };
}

export * from './agent-message-e2e-registry-harness.js';
export * from './agent-message-e2e-steps-harness.js';

export interface RuntimeRecord {
  sends: { input: SendAgentMessageInput; result: SendAgentMessageResult }[];
  steps: RunAgentStepInput[];
  statuses: { taskId: string; status: string }[];
  events: { taskId: string; type: string }[];
  starts: StartRecord[];
  rejectedStarts: StartRecord[];
}

export interface StartRecord {
  workflowId: string;
  taskId: string;
  userId: string;
  ownerAgentId: string;
}

export interface E2eTemporalOptions {
  sendAgentMessage: (input: SendAgentMessageInput) => Promise<SendAgentMessageResult>;
  runAgentStep?: StepScript;
  setTaskStatus?: (input: { userId: string; taskId: string; status: string }) => Promise<void>;
  allowedUserIds?: readonly string[];
}

export interface E2eTemporal {
  env: TestWorkflowEnvironment;
  temporal: WorkflowStarter;
  record: RuntimeRecord;
  setStep(script: StepScript): void;
  resolveApproval(taskId: string, approvalId: string, approved: boolean): Promise<void>;
  result(taskId: string): Promise<unknown>;
  countExecutions(taskId: string): Promise<number>;
  close(): Promise<void>;
}

const WORKFLOWS_PATH = fileURLToPath(new URL('./workflows/task-workflow.ts', import.meta.url));

export async function startE2eTemporal(options: E2eTemporalOptions): Promise<E2eTemporal> {
  const testing = await import('@temporalio/testing');
  const workerMod = await import('@temporalio/worker');
  const env = await testing.TestWorkflowEnvironment.createTimeSkipping(timeSkippingOptions());
  const record: RuntimeRecord = {
    ...{ sends: [], steps: [], statuses: [], events: [], starts: [], rejectedStarts: [] },
  };
  let script: StepScript = options.runAgentStep ?? repliesWith();
  const runtimeActs = {
    sendAgentMessage: async (input: SendAgentMessageInput) => {
      const result = await options.sendAgentMessage(input);
      record.sends.push({ input, result });
      return result;
    },
    setTaskStatus: async (i: { userId: string; taskId: string; status: string }) => {
      record.statuses.push({ taskId: i.taskId, status: i.status });
      await options.setTaskStatus?.(i);
    },
    buildContext: () =>
      Promise.resolve({
        context: { turns: [], memoryItems: [] },
        instructions: 'e2e',
        modelClass: 'triage',
        tools: [],
        definitionVersion: '1',
      }),
    appendTaskEvent: (i: { taskId: string; type: string }) => {
      record.events.push({ taskId: i.taskId, type: i.type });
      return Promise.resolve({ eventId: ulid() });
    },
    mustWaitForTurn: () => Promise.resolve(false),
  };
  const workerActs: WorkerActivities = {
    runAgentStep: (input) => {
      record.steps.push(input);
      return script(input);
    },
  };
  const create = (taskQueue: string, activities: object): Promise<Worker> =>
    workerMod.Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath: WORKFLOWS_PATH,
      activities,
    });
  const workers = await Promise.all([
    create(AGENT_RUNTIME_QUEUE, runtimeActs),
    create(AGENT_WORKER_QUEUE, workerActs),
  ]);
  const running = Promise.all(workers.map((w) => w.run()));
  const allowed = options.allowedUserIds;
  const temporal: WorkflowStarter = {
    workflow: {
      start: (name, o) => {
        const input: ChannelTaskInput = o.args[0];
        if (allowed !== undefined && !allowed.includes(input.userId)) return Promise.resolve({});
        const attempt: StartRecord = {
          ...{ workflowId: o.workflowId, taskId: input.taskId },
          ...{ userId: input.userId, ownerAgentId: input.ownerAgentId },
        };
        return env.client.workflow.start(name, o).then(
          (started) => {
            record.starts.push(attempt);
            return started;
          },
          (error: unknown) => {
            if (error instanceof WorkflowExecutionAlreadyStartedError) {
              record.rejectedStarts.push(attempt);
            }
            throw error;
          },
        );
      },
    },
  };
  const handle = (taskId: string) => env.client.workflow.getHandle(workflowIdFor(taskId));
  return {
    env,
    temporal,
    record,
    setStep: (s) => void (script = s),
    resolveApproval: (taskId, approvalId, approved) =>
      handle(taskId).signal(APPROVAL_RESOLVED_SIGNAL, { approvalId, approved }),
    result: (taskId) => handle(taskId).result(),
    countExecutions: (taskId) => countExecutions(env, taskId),
    async close() {
      workers.forEach((w) => w.shutdown());
      await running;
      await env.teardown();
    },
  };
}

export async function countExecutions(
  env: TestWorkflowEnvironment,
  taskId: string,
): Promise<number> {
  const id = workflowIdFor(taskId);
  try {
    let n = 0;
    for await (const info of env.client.workflow.list({ query: `WorkflowId = "${id}"` })) {
      n += info.workflowId === id ? 1 : 0;
    }
    return n;
  } catch {
    try {
      await env.client.workflow.getHandle(id).describe();
      return 1;
    } catch {
      return 0;
    }
  }
}
