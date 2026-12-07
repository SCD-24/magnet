/*
 * Temporal test harness for task-workflow-delegation.temporal.test.ts: a time-skipping
 * environment whose agent-runtime worker also serves the delegation activities, so delegated
 * child task workflows run on the same workers. Test-only (excluded from the build).
 */
import { fileURLToPath } from 'node:url';
import type {
  CollectDelegationResultInput,
  CollectDelegationResultResult,
  CollectSubAgentResultInput,
  CollectSubAgentResultResult,
  EndSubAgentsInput,
  FailPlanRunInput,
  MergeSubAgentWorkspacesInput,
  MergeSubAgentWorkspacesResult,
  PrepareDelegationInput,
  PrepareDelegationResult,
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  PrepareSubAgentWorkspaceInput,
  PrepareSubAgentWorkspaceResult,
  RunAgentStepInput,
  RequestWrapUpInput,
  RequestWrapUpResult,
  RunPlanRunInput,
  RunPlanRunResult,
  RuntimeActivities,
} from '@magnet/runtime-contracts';
import type { PlanRunActivities } from '../activities.js';
import type { TaskCancelActivities, TaskCancelRecord } from '../task-cancel-record.js';
import type { ScratchActivities } from '../task-scratch-activity.js';
import type { ThreadTurnActivities } from '../thread-turn.js';
import { timeSkippingOptions } from '../__fixtures__/temporal.js';
import { scratchHarnessActivities } from './task-scratch-harness.js';

const TESTING_MODULE = '@temporalio/testing';
const WORKER_MODULE = '@temporalio/worker';

/** A replaceable activity implementation plus the inputs it was called with. */
export interface Stub<I, O> {
  impl: (i: I) => Promise<O>;
  inputs: I[];
}

interface Handle {
  signal(name: string, arg: unknown): Promise<void>;
  result(): Promise<unknown>;
  cancel(): Promise<void>;
  describe(): Promise<{ status: { name: string } }>;
}

export interface DelegationHarness {
  step: Stub<RunAgentStepInput, unknown>;
  prepare: Stub<PrepareDelegationInput, PrepareDelegationResult>;
  collect: Stub<CollectDelegationResultInput, CollectDelegationResultResult>;
  /** prepareSubAgent; rejects every spawn until a test replaces `impl`. */
  prepareSub: Stub<PrepareSubAgentInput, PrepareSubAgentResult>;
  /** collectSubAgentResult; an error result until a test replaces `impl`. */
  collectSub: Stub<CollectSubAgentResultInput, CollectSubAgentResultResult>;
  /** endSubAgents; `inputs` holds every call, in order. */
  endSub: Stub<EndSubAgentsInput, void>;
  /** prepareSubAgentWorkspace; a failed folder until a test replaces `impl`. */
  prepareWorkspace: Stub<PrepareSubAgentWorkspaceInput, PrepareSubAgentWorkspaceResult>;
  /** mergeSubAgentWorkspaces; no lines until a test replaces `impl`. */
  mergeWorkspaces: Stub<MergeSubAgentWorkspacesInput, MergeSubAgentWorkspacesResult>;
  /** requestWrapUp; `inputs` holds every call, in order. Not requested until a test replaces `impl`. */
  wrapUp: Stub<RequestWrapUpInput, RequestWrapUpResult>;
  /** runPlanRun; `inputs` counts every attempt. Fails until a test replaces `impl`. */
  planRun: Stub<RunPlanRunInput, RunPlanRunResult>;
  /** failPlanRun; `inputs` holds every call, in order. */
  failPlan: Stub<FailPlanRunInput, void>;
  /** `<taskId>:status:<status>` per setTaskStatus call, in order. */
  statuses: string[];
  /** Payload of every recordTaskCancelled call, in order. */
  cancelled: TaskCancelRecord['payload'][];
  /** Resolves once the task records the status (now or later). */
  statusReached(taskId: string, status: string): Promise<void>;
  /** Start the coordinator task 'T' (owner 'A', thread 'TH') under a fresh workflow id. */
  start(): Promise<Handle>;
  handleOf(workflowId: string): Handle;
  close(): Promise<void>;
}

const input = {
  taskId: 'T',
  userId: 'U',
  ownerAgentId: 'A',
  threadId: 'TH',
  sourceEventId: 'E',
  mode: 'normal',
  userText: 'hello',
};

function stub<I, O>(impl: (i: I) => Promise<O>): Stub<I, O> {
  return { impl, inputs: [] };
}

function recorded<I, O>(s: Stub<I, O>): (i: I) => Promise<O> {
  return (i) => {
    s.inputs.push(i);
    return s.impl(i);
  };
}

function statusTracker(): Pick<DelegationHarness, 'statuses' | 'statusReached'> & {
  record(key: string): void;
} {
  const statuses: string[] = [];
  const waiters: { key: string; resolve: () => void }[] = [];
  return {
    statuses,
    statusReached: (taskId, status) =>
      new Promise<void>((resolve) => {
        const key = `${taskId}:status:${status}`;
        if (statuses.includes(key)) resolve();
        else waiters.push({ key, resolve });
      }),
    record(key) {
      statuses.push(key);
      for (const w of waiters.filter((x) => x.key === key)) w.resolve();
    },
  };
}

type ActivityStubs = Pick<
  DelegationHarness,
  | 'prepare'
  | 'collect'
  | 'prepareSub'
  | 'collectSub'
  | 'endSub'
  | 'prepareWorkspace'
  | 'mergeWorkspaces'
  | 'wrapUp'
  | 'planRun'
  | 'failPlan'
>;

/** The activity stubs with their defaults: delegation unset, sub-agents refused, cleanup a no-op. */
function activityStubs(): ActivityStubs {
  const rejected = (): Promise<never> => Promise.reject(new Error('unset'));
  return {
    prepare: stub(rejected),
    collect: stub(rejected),
    prepareSub: stub(() => Promise.resolve({ status: 'rejected', error: 'not stubbed' })),
    collectSub: stub(() => Promise.resolve({ content: 'not stubbed', isError: true })),
    endSub: stub(() => Promise.resolve()),
    prepareWorkspace: stub(() => Promise.resolve({ status: 'failed', error: 'not stubbed' })),
    mergeWorkspaces: stub(() => Promise.resolve({ notes: [], extra: '' })),
    wrapUp: stub(() => Promise.resolve({ requested: false })),
    planRun: stub(rejected),
    failPlan: stub(() => Promise.resolve()),
  };
}

function runtimeActivities(
  h: ActivityStubs,
  record: (key: string) => void,
  cancelled: TaskCancelRecord['payload'][],
): Required<RuntimeActivities> &
  ThreadTurnActivities &
  TaskCancelActivities &
  PlanRunActivities &
  ScratchActivities {
  return {
    ...scratchHarnessActivities,
    sendAgentMessage: () => Promise.resolve({ status: 'sent', messageId: 'M', duplicate: false }),
    prepareDelegation: recorded(h.prepare),
    collectDelegationResult: recorded(h.collect),
    prepareSubAgent: recorded(h.prepareSub),
    collectSubAgentResult: recorded(h.collectSub),
    endSubAgents: recorded(h.endSub),
    prepareSubAgentWorkspace: recorded(h.prepareWorkspace),
    mergeSubAgentWorkspaces: recorded(h.mergeWorkspaces),
    requestWrapUp: recorded(h.wrapUp),
    runPlanRun: recorded(h.planRun),
    failPlanRun: recorded(h.failPlan),
    setTaskStatus: (i) => {
      record(`${i.taskId}:status:${i.status}`);
      return Promise.resolve();
    },
    readControlHolder: () => Promise.resolve({ holder: 'unknown', clientAbsent: true }),
    buildContext: () =>
      Promise.resolve({
        context: { turns: [], memoryItems: [] },
        instructions: 'i',
        modelClass: 'triage',
        tools: [],
        definitionVersion: '7',
      }),
    appendTaskEvent: () => Promise.resolve({ eventId: 'EV' }),
    recordTaskCancelled: (i) => {
      record(`${i.taskId}:status:cancelled`);
      cancelled.push(i.payload);
      return Promise.resolve({ kind: 'cancelled' as const });
    },
    mustWaitForTurn: () => Promise.resolve(false),
  };
}

type Worker = { run(): Promise<void>; shutdown(): void };

/* eslint-disable @typescript-eslint/no-explicit-any */
async function startWorkers(env: any, queues: Record<string, object>): Promise<Worker[]> {
  const workerMod: any = await import(WORKER_MODULE);
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const workflowsPath = fileURLToPath(new URL('./task-workflow.ts', import.meta.url));
  const create = ([taskQueue, activities]: [string, object]): Promise<Worker> =>
    workerMod.Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath,
      activities,
    });
  return Promise.all(Object.entries(queues).map(create));
}

/**
 * Start a time-skipping environment with agent-runtime and agent-worker workers.
 * @returns the harness; call close() in teardown.
 */
export async function startDelegationHarness(): Promise<DelegationHarness> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const testing: any = await import(TESTING_MODULE);
  const env = await testing.TestWorkflowEnvironment.createTimeSkipping(timeSkippingOptions());
  const tracker = statusTracker();
  const step = stub<RunAgentStepInput, unknown>(() => Promise.reject(new Error('unset')));
  const stubs = activityStubs();
  const cancelled: TaskCancelRecord['payload'][] = [];
  const workers = await startWorkers(env, {
    'agent-runtime': runtimeActivities(stubs, (k) => tracker.record(k), cancelled),
    'agent-worker': { runAgentStep: recorded(step) },
  });
  const running = Promise.all(workers.map((w) => w.run()));
  let runs = 0;
  return {
    ...{
      step,
      ...stubs,
      statuses: tracker.statuses,
      statusReached: tracker.statusReached,
      cancelled,
    },
    start: () => {
      runs += 1;
      const workflowId = `dwf-${String(runs)}`;
      return env.workflowClient.start('taskWorkflow', {
        taskQueue: 'agent-runtime',
        workflowId,
        args: [input],
      });
    },
    handleOf: (workflowId) => env.workflowClient.getHandle(workflowId),
    close: async () => {
      for (const w of workers) w.shutdown();
      await running;
      await env.teardown();
    },
  };
}
