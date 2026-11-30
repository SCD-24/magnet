import { fileURLToPath } from 'node:url';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  SERVER_TIMEOUT_MS,
  temporalEnabled,
  timeSkippingOptions,
} from '../__fixtures__/temporal.js';
import { COMPACT_WORKFLOW_NAME, compactWorkflowId } from '../thread-compact-record.js';
import type { CompactThreadInput, RecordThreadSummaryInput } from '../thread-compact-record.js';
import { IDLE_CHECK_INTERVAL_MS, IDLE_WAIT_CAP_MS } from './compact-thread.js';

/* Needs the Temporal test server; runs only when TEMPORAL_TEST_SERVER is set (CI sets it). */
const INPUT: CompactThreadInput = { userId: 'U', threadId: 'TH', agentId: 'A', room: false };
const SUMMARY = { summary: 'earlier talk', summaryUntil: '2026-01-02T03:04:05.678Z', turnCount: 4 };
type History = { events?: { timerStartedEventAttributes?: unknown }[] };

const timersOf = (history: unknown): number =>
  ((history as History).events ?? []).filter((e) => e.timerStartedEventAttributes != null).length;

/** What the fake activities do and saw. */
interface Fakes {
  calls: string[];
  running: () => boolean;
  summarise: () => Promise<typeof SUMMARY | { summary: ''; summaryUntil: null; turnCount: 0 }>;
  recorded: RecordThreadSummaryInput[];
}

async function startHarness() {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const testing: any = await import('@temporalio/testing');
  const workerMod: any = await import('@temporalio/worker');
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const env = await testing.TestWorkflowEnvironment.createTimeSkipping(timeSkippingOptions());
  const f: Fakes = {
    calls: [],
    running: () => false,
    summarise: () => Promise.resolve(SUMMARY),
    recorded: [],
  };
  const runtimeActs = {
    threadHasRunningTask: () => {
      f.calls.push('running?');
      return Promise.resolve(f.running());
    },
    recordThreadSummary: (input: RecordThreadSummaryInput) => {
      f.calls.push('record');
      f.recorded.push(input);
      return Promise.resolve({ recorded: true });
    },
  };
  const workerActs = {
    summariseThread: () => {
      f.calls.push('summarise');
      return f.summarise();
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
  const workers = (await Promise.all([
    mk('agent-runtime', runtimeActs),
    mk('agent-worker', workerActs),
  ])) as { run(): Promise<void>; shutdown(): void }[];
  const running = Promise.all(workers.map((w) => w.run()));
  const start = () =>
    env.workflowClient.start(COMPACT_WORKFLOW_NAME, {
      taskQueue: 'agent-runtime',
      workflowId: compactWorkflowId(INPUT.threadId),
      args: [INPUT],
    });
  const close = async () => {
    workers.forEach((w) => {
      w.shutdown();
    });
    await running;
    await env.teardown();
  };
  return { f, start, close };
}

describe.skipIf(!temporalEnabled)('compactThread workflow', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => {
    h = await startHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    h.f.calls.length = 0;
    h.f.recorded.length = 0;
    h.f.running = () => false;
    h.f.summarise = () => Promise.resolve(SUMMARY);
  });

  it(
    'waits while a task of the thread runs, then summarises once and records it',
    async () => {
      h.f.running = () => h.f.calls.length < 3;
      const handle = await h.start();
      expect(await handle.result()).toEqual({ status: 'compacted' });
      expect(h.f.calls).toEqual(['running?', 'running?', 'running?', 'summarise', 'record']);
      expect(h.f.recorded).toEqual([{ ...INPUT, ...SUMMARY }]);
      expect(timersOf(await handle.fetchHistory())).toBe(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'summarises anyway once the wait cap is reached',
    async () => {
      h.f.running = () => true;
      const handle = await h.start();
      expect(await handle.result()).toEqual({ status: 'compacted' });
      const sleeps = IDLE_WAIT_CAP_MS / IDLE_CHECK_INTERVAL_MS;
      expect(timersOf(await handle.fetchHistory())).toBe(sleeps);
      expect(h.f.calls.filter((c) => c === 'summarise')).toHaveLength(1);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'records nothing for an empty thread',
    async () => {
      h.f.summarise = () => Promise.resolve({ summary: '', summaryUntil: null, turnCount: 0 });
      expect(await (await h.start()).result()).toEqual({ status: 'empty' });
      expect(h.f.calls).toEqual(['running?', 'summarise']);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'ends without recording when summarising fails, and a later request runs again',
    async () => {
      h.f.summarise = () => Promise.reject(new Error('model down'));
      expect(await (await h.start()).result()).toEqual({ status: 'failed' });
      expect(h.f.calls).not.toContain('record');
      h.f.summarise = () => Promise.resolve(SUMMARY);
      expect(await (await h.start()).result()).toEqual({ status: 'compacted' });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'refuses a second start while one runs for the thread',
    async () => {
      let release = (): void => undefined;
      const held = new Promise<typeof SUMMARY>((resolve) => {
        release = () => resolve(SUMMARY);
      });
      h.f.summarise = () => held;
      const first = await h.start();
      await expect(h.start()).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
      release();
      expect(await first.result()).toEqual({ status: 'compacted' });
      expect(h.f.calls.filter((c) => c === 'summarise')).toHaveLength(1);
    },
    SERVER_TIMEOUT_MS,
  );
});
