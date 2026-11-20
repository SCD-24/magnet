import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApplicationFailure } from '@temporalio/workflow';
import { PLAN_RUN_ATTEMPTS, PLAN_RUN_FAILED_TEXT } from '@magnet/runtime-contracts';
import type {
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  RunAgentStepInput,
  RunPlanRunResult,
  SpawnCall,
} from '@magnet/runtime-contracts';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import {
  type DelegationHarness,
  startDelegationHarness,
} from './task-workflow-delegation-harness.js';

const ULID_LENGTH = 26;
const STATE = { messages: [], pending: [] };
const RQ1 = '01K9RQ00000000000000000001';
const RQ2 = '01K9RQ00000000000000000002';
const RUN = '01K9RN00000000000000000001';
/** What the runPlanRun activity answers for a finished run. */
const PASSED: RunPlanRunResult = { content: 'checks passed: 2 of 2', taint: ['web'] };

type Step = (i: RunAgentStepInput) => Promise<unknown>;
const replies: Step = (i) => Promise.resolve({ kind: 'replied', replyEventId: i.taskId });

/** A spawn call as the worker's plan executor settles a runtime run: empty input, planRun mark. */
const planRunCall = (rq: string): SpawnCall => ({
  toolUseId: `toolu_${rq}`,
  requestId: rq,
  input: {},
  planRun: { runId: RUN },
});
const spawnCall = (rq: string): SpawnCall => ({
  toolUseId: `toolu_${rq}`,
  requestId: rq,
  input: { name: `worker ${rq}`, brief: 'do the work', tools: [], skills: [] },
});

describe.skipIf(!temporalEnabled)('taskWorkflow plan runs', () => {
  let h: DelegationHarness;
  let tag = 0;
  beforeAll(async () => {
    h = await startDelegationHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    tag += 1;
    for (const s of [h.step, h.prepareSub, h.collectSub, h.planRun, h.failPlan]) {
      s.inputs.length = 0;
    }
    h.prepareSub.impl = started;
    h.collectSub.impl = (i) =>
      Promise.resolve({ content: `${i.outcome}:${i.name}`, isError: false });
    h.planRun.impl = () => Promise.resolve(PASSED);
  });

  /** A ULID-shaped child task id of this test; unique so REJECT_DUPLICATE never trips. */
  const child = (rq: string): string =>
    `01K9CT${String(tag)}X${rq}`.slice(0, ULID_LENGTH - 1) + rq.slice(-1);
  const started = (i: PrepareSubAgentInput): Promise<PrepareSubAgentResult> =>
    Promise.resolve({
      ...{ status: 'started', subAgentId: `SA${i.requestId}`, childTaskId: child(i.requestId) },
      name: `worker ${i.requestId}`,
      childInput: {
        ...{ taskId: child(i.requestId), userId: 'U', ownerAgentId: `SA${i.requestId}` },
        ...{ threadId: child(i.requestId), sourceEventId: i.requestId, mode: 'normal' },
        userText: 'do the work',
      },
    });

  /** The parent's first round suspends with these spawn calls; every other step replies. */
  const parent =
    (...spawnCalls: SpawnCall[]): Step =>
    (i) => {
      if (i.taskId !== 'T' || i.resume !== undefined) return replies(i);
      const empty = { kind: 'delegations', calls: [], messageCalls: [], approvalIds: [] };
      return Promise.resolve({ ...empty, state: STATE, spawnCalls });
    };
  const parentResume = () => h.step.inputs.filter((i) => i.taskId === 'T')[1]?.resume;
  const childTasks = (): string[] => h.step.inputs.map((i) => i.taskId).filter((t) => t !== 'T');
  const resultOf = (rq: string, out: object) => ({
    type: 'tool_result',
    toolUseId: `toolu_${rq}`,
    ...out,
  });
  const RUN_INPUT = { userId: 'U', taskId: 'T', parentAgentId: 'A', runId: RUN };

  it(
    'resumes a plan-run call with the activity result and starts no child',
    async () => {
      h.step.impl = parent(planRunCall(RQ1));
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.planRun.inputs).toEqual([RUN_INPUT]);
      expect(parentResume()).toEqual({
        ...STATE,
        completed: [resultOf(RQ1, { content: PASSED.content, taint: ['web'], isError: false })],
      });
      expect(h.prepareSub.inputs).toEqual([]);
      expect(childTasks()).toEqual([]);
      expect(h.failPlan.inputs).toEqual([]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'runs a plan-run call beside a spawn: one child, both results',
    async () => {
      h.step.impl = parent(planRunCall(RQ1), spawnCall(RQ2));
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.prepareSub.inputs.map((i) => i.requestId)).toEqual([RQ2]);
      expect(childTasks()).toEqual([child(RQ2)]);
      expect(parentResume()?.completed).toEqual([
        resultOf(RQ2, { content: `completed:worker ${RQ2}`, isError: false }),
        resultOf(RQ1, { content: PASSED.content, taint: ['web'], isError: false }),
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'answers a run that fails every attempt with the failure text, fails its row once, goes on',
    async () => {
      h.planRun.impl = () => Promise.reject(ApplicationFailure.retryable('vm down'));
      h.step.impl = parent(planRunCall(RQ1));
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.planRun.inputs).toHaveLength(PLAN_RUN_ATTEMPTS);
      expect(h.failPlan.inputs).toEqual([{ userId: 'U', runId: RUN, error: 'activity_failed' }]);
      expect(parentResume()?.completed).toEqual([
        resultOf(RQ1, { content: PLAN_RUN_FAILED_TEXT, isError: true }),
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'schedules no plan-run activity for a step without a plan-run call',
    async () => {
      h.step.impl = parent(spawnCall(RQ1));
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(childTasks()).toEqual([child(RQ1)]);
      expect(h.planRun.inputs).toEqual([]);
      expect(h.failPlan.inputs).toEqual([]);
    },
    SERVER_TIMEOUT_MS,
  );

  // Last: after a cancellation the test server no longer skips time.
  it(
    'cancels cleanly while the run is going and fails its row once',
    async () => {
      let running: () => void = () => undefined;
      const reached = new Promise<void>((resolve) => (running = resolve));
      let release: (r: RunPlanRunResult) => void = () => undefined;
      h.planRun.impl = () => {
        running();
        return new Promise((resolve) => (release = resolve));
      };
      h.step.impl = parent(planRunCall(RQ1));
      const handle = await h.start();
      await reached;
      await handle.cancel();
      await expect(handle.result()).rejects.toThrow();
      release(PASSED);
      expect((await handle.describe()).status.name).toBe('CANCELLED');
      expect(h.failPlan.inputs).toEqual([{ userId: 'U', runId: RUN, error: 'cancelled' }]);
      expect(parentResume()).toBeUndefined();
    },
    SERVER_TIMEOUT_MS,
  );
});
