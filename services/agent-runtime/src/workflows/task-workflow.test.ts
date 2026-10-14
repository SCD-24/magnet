import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RuntimeActivities } from '@magnet/runtime-contracts';

/*
 * Needs a Temporal test server (binary download), so it only runs when
 * TEMPORAL_TEST_SERVER is set. @temporalio/testing is imported dynamically.
 * One time-skipping environment is shared by all tests.
 */
const enabled = Boolean(process.env['TEMPORAL_TEST_SERVER']);
const TESTING_MODULE = '@temporalio/testing';
const WORKER_MODULE = '@temporalio/worker';
const SERVER_TIMEOUT_MS = 120_000;

const input = {
  taskId: 'T',
  userId: 'U',
  ownerAgentId: 'A',
  threadId: 'TH',
  sourceEventId: 'E',
  mode: 'normal',
  userText: 'hello',
};

interface Harness {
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
  const env = await testing.TestWorkflowEnvironment.createTimeSkipping();
  const calls: string[] = [];
  const events: { type: string; payload: unknown }[] = [];
  let failStep = false;
  let runs = 0;
  const workerActs = {
    runAgentStep: () => {
      calls.push('runAgentStep');
      return failStep ? Promise.reject(new Error('boom')) : Promise.resolve({ kind: 'replied', replyEventId: 'R' });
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

describe.skipIf(!enabled)('taskWorkflow', () => {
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
  });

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
