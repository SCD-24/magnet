import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RuntimeActivities } from '@magnet/runtime-contracts';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
  timeSkippingOptions,
} from '../__fixtures__/temporal.js';

/*
 * Needs a Temporal test server (binary download), so it only runs when
 * TEMPORAL_TEST_SERVER is set (CI sets it). @temporalio/testing is imported
 * dynamically. One time-skipping environment is shared by all tests.
 */
const TESTING_MODULE = '@temporalio/testing';
const WORKER_MODULE = '@temporalio/worker';

const input = {
  taskId: 'T',
  userId: 'U',
  ownerAgentId: 'A',
  threadId: 'TH',
  sourceEventId: 'E',
  mode: 'normal',
  userText: 'hello',
};

interface StepControl {
  impl: (i: { resume?: unknown }) => Promise<unknown>;
  inputs: { resume?: unknown; model?: unknown }[];
}

interface Handle {
  signal(name: string, arg: unknown): Promise<void>;
  result(): Promise<unknown>;
}

interface Harness {
  step: StepControl;
  start(): Promise<Handle>;
  calls: string[];
  events: { type: string; payload: unknown }[];
  run(failStep: boolean): Promise<unknown>;
  close(): Promise<void>;
}

function recordingActivities(
  calls: string[],
  events: { type: string; payload: unknown }[],
): RuntimeActivities {
  return {
    setTaskStatus: (i) => {
      calls.push(`status:${i.status}`);
      return Promise.resolve();
    },
    buildContext: () => {
      calls.push('buildContext');
      return Promise.resolve({
        context: { turns: [], memoryItems: [] },
        instructions: 'i',
        modelClass: 'triage',
        tools: [],
        definitionVersion: '',
        model: { provider: 'openai', id: 'gpt-x' },
      });
    },
    appendTaskEvent: (i) => {
      calls.push(`event:${i.type}`);
      events.push({ type: i.type, payload: i.payload });
      return Promise.resolve({ eventId: 'EV' });
    },
  };
}

async function startHarness(): Promise<Harness> {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const testing: any = await import(TESTING_MODULE);
  const workerMod: any = await import(WORKER_MODULE);
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const env = await testing.TestWorkflowEnvironment.createTimeSkipping(timeSkippingOptions());
  const calls: string[] = [];
  const events: { type: string; payload: unknown }[] = [];
  let failStep = false;
  let runs = 0;
  const replied = (): Promise<unknown> => Promise.resolve({ kind: 'replied', replyEventId: 'R' });
  const step: StepControl = { impl: replied, inputs: [] };
  const workerActs = {
    runAgentStep: (i: { resume?: unknown; model?: unknown }) => {
      calls.push('runAgentStep');
      step.inputs.push(i);
      return failStep ? Promise.reject(new Error('boom')) : step.impl(i);
    },
  };
  const workflowsPath = fileURLToPath(new URL('./task-workflow.ts', import.meta.url));
  const mk = (taskQueue: string, activities: object): unknown =>
    workerMod.Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath,
      activities,
    });
  const [w1, w2] = (await Promise.all([
    mk('agent-runtime', recordingActivities(calls, events)),
    mk('agent-worker', workerActs),
  ])) as { run(): Promise<void>; shutdown(): void }[];
  const running = Promise.all([w1?.run(), w2?.run()]);
  return {
    step,
    start: async () => {
      failStep = false;
      runs += 1;
      return env.workflowClient.start('taskWorkflow', {
        taskQueue: 'agent-runtime',
        workflowId: `wf-${String(runs)}`,
        args: [input],
      });
    },
    calls,
    events,
    run: (fail) => {
      failStep = fail;
      runs += 1;
      return env.workflowClient.execute('taskWorkflow', {
        taskQueue: 'agent-runtime',
        workflowId: `wf-${String(runs)}`,
        args: [input],
      });
    },
    close: async () => {
      w1?.shutdown();
      w2?.shutdown();
      await running;
      await env.teardown();
    },
  };
}

describe.skipIf(!temporalEnabled)('taskWorkflow', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    h.calls.length = 0;
    h.events.length = 0;
    h.step.inputs.length = 0;
    h.step.impl = () => Promise.resolve({ kind: 'replied', replyEventId: 'R' });
  });

  const STATE = { messages: [], pending: [] };
  const awaiting = (ids: string[]): Promise<unknown> =>
    Promise.resolve({ kind: 'awaiting_approval', approvalIds: ids, state: STATE });
  const awaitThenReply =
    (ids: string[]) =>
    (i: { resume?: unknown }): Promise<unknown> =>
      i.resume === undefined
        ? awaiting(ids)
        : Promise.resolve({ kind: 'replied', replyEventId: 'R' });

  it(
    'resumes with state after the approval signal',
    async () => {
      h.step.impl = awaitThenReply(['AP']);
      const handle = await h.start();
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs[1]?.resume).toEqual(STATE);
      expect(h.calls).toContain('status:awaiting_approval');
      expect(h.calls.at(-2)).toBe('status:done');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'resumes after the wait timeout without a signal',
    async () => {
      h.step.impl = awaitThenReply(['AP']);
      const handle = await h.start();
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'fails with task.failed after too many waits',
    async () => {
      h.step.impl = () => awaiting(['AP']);
      const handle = await h.start();
      await expect(handle.result()).rejects.toThrow();
      expect(h.step.inputs).toHaveLength(9);
      expect(h.events.at(-1)?.type).toBe('task.failed');
      expect(h.events.at(-1)?.payload).toMatchObject({ error: 'too_many_approval_waits' });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'ignores duplicate signals',
    async () => {
      h.step.impl = awaitThenReply(['AP']);
      const handle = await h.start();
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: false });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'runs the happy path in order',
    async () => {
      expect(await h.run(false)).toEqual({ replyEventId: 'R' });
      expect(h.calls).toEqual([
        'status:running',
        'buildContext',
        'runAgentStep',
        'status:done',
        'event:task.completed',
      ]);
      expect(h.events.at(-1)?.payload).toMatchObject({ taskId: 'T', threadId: 'TH' });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'passes the pinned model to runAgentStep',
    async () => {
      await h.run(false);
      expect(h.step.inputs[0]?.model).toEqual({ provider: 'openai', id: 'gpt-x' });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'emits task.failed when the step fails',
    async () => {
      await expect(h.run(true)).rejects.toThrow();
      expect(h.calls).toContain('status:failed');
      expect(h.events.at(-1)?.type).toBe('task.failed');
      expect(h.events.at(-1)?.payload).toMatchObject({ taskId: 'T', threadId: 'TH' });
    },
    SERVER_TIMEOUT_MS,
  );
});

describe('taskWorkflow module', () => {
  it('exports taskWorkflow', async () => {
    const mod = await import('./task-workflow.js');
    expect(typeof mod.taskWorkflow).toBe('function');
  });
});
