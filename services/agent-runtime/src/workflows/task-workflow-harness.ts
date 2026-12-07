/*
 * Temporal test harness for task-workflow.test.ts: a time-skipping environment with recording
 * activities. Test-only (excluded from the build).
 */
import { fileURLToPath } from 'node:url';
import {
  temporalClientDataConverter,
  temporalWorkerDataConverter,
} from '@magnet/service-kit/temporal';
import type {
  RunContext,
  RuntimeActivities,
  SendAgentMessageInput,
} from '@magnet/runtime-contracts';
import type { DeliveryActivities } from '../delivery-types.js';
import type { QuestionActivities } from '../question-answer.js';
import type { QuestionExpiryActivities } from '../question-expiry.js';
import type { ScratchActivities } from '../task-scratch-activity.js';
import { expiryActivities, newExpiryControl } from './question-expiry-harness.js';
import { scratchHarnessActivities } from './task-scratch-harness.js';
import type { ExpiryControl } from './question-expiry-harness.js';
import type { TaskCancelActivities, TaskCancelOutcome } from '../task-cancel-record.js';
import type { ThreadTurnActivities } from '../thread-turn.js';
import { timeSkippingOptions } from '../__fixtures__/temporal.js';
import type { ControlHolder } from './control-wait.js';

/*
 * Needs a Temporal test server (binary download), so it only runs when
 * TEMPORAL_TEST_SERVER is set (CI sets it). @temporalio/testing is imported
 * dynamically. Each startHarness() call creates (and close() tears down) its own
 * time-skipping environment.
 */
const TESTING_MODULE = '@temporalio/testing';
const WORKER_MODULE = '@temporalio/worker';
const CLIENT_MODULE = '@temporalio/client';

const input = {
  taskId: 'T',
  userId: 'U',
  ownerAgentId: 'A',
  threadId: 'TH',
  sourceEventId: 'E',
  mode: 'normal',
  userText: 'hello',
};

/** An origin channel: a task run with it delivers its reply (loadReplyText, then deliverNotify). */
export const CHANNEL = { kind: 'slack', conversationRef: 'C1', externalUserId: 'X1' };

interface StepControl {
  impl: (i: { resume?: unknown }) => Promise<unknown>;
  inputs: {
    resume?: unknown;
    model?: unknown;
    unattended?: unknown;
    tools?: unknown;
    context?: unknown;
    attachments?: unknown;
  }[];
}

interface SendControl {
  impl: (i: SendAgentMessageInput) => Promise<unknown>;
  inputs: SendAgentMessageInput[];
}

/** The mustWaitForTurn activity: `impl` answers (default false = go); `inputs` records each check. */
interface TurnControl {
  impl: () => Promise<boolean>;
  inputs: { userId: string; taskId: string }[];
}

/**
 * The readControlHolder activity: answers `answers` in order, repeating the last (default: no
 * client); `reads` counts calls.
 */
interface HolderControl {
  answers: ControlHolder[];
  reads: number;
}

const NO_CLIENT: ControlHolder = { holder: 'unknown', clientAbsent: true };

interface Handle {
  workflowId: string;
  signal(name: string, arg: unknown): Promise<void>;
  query(name: string): Promise<unknown>;
  result(): Promise<unknown>;
  cancel(): Promise<void>;
  describe(): Promise<{ status: { name: string } }>;
  fetchHistory(): Promise<unknown>;
}

export interface Harness {
  step: StepControl;
  /** Extra RunContext fields buildContext returns (self/teammates); empty = an old context. */
  roster: Pick<RunContext, 'self' | 'teammates'>;
  send: SendControl;
  turn: TurnControl;
  control: HolderControl;
  expiry: ExpiryControl;
  /** Resolves once setTaskStatus records `status` (from now on). */
  statusSeen(status: string): Promise<void>;
  /** Hold setTaskStatus(`status`) after it records, until the returned release is called. */
  holdStatus(status: string): () => void;
  /** setTaskStatus(status) records, then rejects with the mapped error; none by default. */
  failStatus: Map<string, Error>;
  /** The end the step committed, as recordTaskCancelled finds it under the lock; none by default. */
  committed: { end?: TaskCancelOutcome };
  /** recordTaskCancelled rejects (retryably) while `remaining` > 0, counting down; 0 by default. */
  cancelFailures: { remaining: number };
  start(unattended?: boolean, extra?: object): Promise<Handle>;
  calls: string[];
  events: { type: string; payload: unknown }[];
  run(failStep: boolean, unattended?: boolean, extra?: object): Promise<unknown>;
  /** Replay `workflowId`'s history (encryption binds to the id); rejects on non-determinism. */
  replay(history: unknown, workflowId?: string): Promise<void>;
  serverNow(): Promise<number>;
  /** Signal a workflow through a client WITHOUT the codec: what policy-guard sends (plain json/plain). */
  signalPlain(workflowId: string, name: string, arg: unknown): Promise<void>;
  close(): Promise<void>;
}

const FINAL_STATUS_CALLS: ReadonlySet<string> = new Set([
  'status:done',
  'status:failed',
  'status:cancelled',
]);

function recordingActivities(
  calls: string[],
  events: { type: string; payload: unknown }[],
  send: SendControl,
  roster: Harness['roster'],
  turn: TurnControl,
  onStatus: (status: string) => Promise<void> = () => Promise.resolve(),
  committed: Harness['committed'] = {},
  cancelFailures: Harness['cancelFailures'] = { remaining: 0 },
  control: HolderControl = { answers: [NO_CLIENT], reads: 0 },
  expiry: ExpiryControl = newExpiryControl(),
): RuntimeActivities &
  Pick<DeliveryActivities, 'loadReplyText' | 'deliverNotify' | 'threadArchived'> &
  ThreadTurnActivities &
  TaskCancelActivities &
  QuestionActivities &
  QuestionExpiryActivities &
  ScratchActivities {
  return {
    ...expiryActivities(expiry),
    ...scratchHarnessActivities,
    // Recorded apart from `calls` so the existing call-order assertions stay unchanged.
    mustWaitForTurn: (i) => {
      turn.inputs.push(i);
      return turn.impl();
    },
    // Recorded so a test with a channel can see whether the reply was delivered.
    loadReplyText: () => {
      calls.push('loadReplyText');
      return Promise.resolve('reply');
    },
    threadArchived: () => Promise.resolve(false), // the thread is live
    deliverNotify: () => {
      calls.push('deliverNotify');
      return Promise.resolve({ delivered: true });
    },
    sendAgentMessage: (i) => {
      calls.push('sendAgentMessage');
      send.inputs.push(i);
      return send.impl(i) as ReturnType<RuntimeActivities['sendAgentMessage']>;
    },
    setTaskStatus: (i) => {
      calls.push(`status:${i.status}`);
      return onStatus(i.status);
    },
    // Recorded apart from `calls` so the existing call-order assertions stay unchanged.
    readControlHolder: () => {
      control.reads += 1;
      const answer = control.answers.length > 1 ? control.answers.shift() : control.answers[0];
      return Promise.resolve(answer ?? NO_CLIENT);
    },
    // Mirrors the database guard: a task whose step committed its end, or that already reached a
    // final status, is left as it is.
    recordTaskCancelled: (i) => {
      if (cancelFailures.remaining > 0) {
        cancelFailures.remaining -= 1;
        return Promise.reject(new Error('cancel_record_down'));
      }
      if (committed.end !== undefined) return Promise.resolve(committed.end);
      if (calls.some((c) => FINAL_STATUS_CALLS.has(c)))
        return Promise.resolve({ kind: 'finished' });
      calls.push('status:cancelled');
      events.push({ type: 'task.cancelled', payload: i.payload });
      return Promise.resolve({ kind: 'cancelled' });
    },
    // The answer text comes from the stored option labels; here it just echoes the chosen ids.
    describeQuestionAnswer: (i) => {
      calls.push('describeQuestionAnswer');
      return Promise.resolve({ content: 'choice:' + i.optionIds.join(','), isError: false });
    },
    buildContext: () => {
      calls.push('buildContext');
      return Promise.resolve({
        context: { turns: [], memoryItems: [], ...roster },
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

/** Harness options. */
export interface HarnessOptions {
  /** Run a worker on the agent-worker queue; false simulates agent-worker being down. */
  withWorker?: boolean;
  /** false bundles the workflow without the turn wait: the shape in-flight histories have. */
  turnWait?: boolean;
  /** TEMPORAL_PAYLOAD_KEY for the client and the workers: the payload encryption of #906. */
  payloadKey?: string;
}

const TURN_WAIT_REQUEST = './turn-wait.js';
/** Stand-in for turn-wait.ts in a pre-turn-wait bundle: no patch marker, no activity. */
const NO_TURN_WAIT = 'var ({ waitForTurn: function () { return Promise.resolve(); } })';
const CANCEL_RETRY_REQUEST = './task-cancel-retry.js';
/** Stand-in for task-cancel-retry.ts: the same unbounded retry, with millisecond backoff. */
const FAST_CANCEL_RETRY =
  "var ({ CANCEL_RECORD_INITIAL_INTERVAL: '10ms', CANCEL_RECORD_MAXIMUM_INTERVAL: '10ms' })";

type ExternalCallback = (err?: Error, result?: string) => void;

/**
 * Bundler options that swap in fast cancel-record retries and, when `turnWait` is false, replace
 * the turn wait with a no-op module.
 */
function bundlerOptionsFor(turnWait: boolean): object {
  const stand = ({ request }: { request?: string }, callback: ExternalCallback): void => {
    if (request === CANCEL_RETRY_REQUEST) callback(undefined, FAST_CANCEL_RETRY);
    else if (!turnWait && request === TURN_WAIT_REQUEST) callback(undefined, NO_TURN_WAIT);
    else callback();
  };
  return {
    webpackConfigHook: (config: { externals?: unknown }) => ({
      ...config,
      externals: [config.externals ?? [], stand].flat(),
    }),
  };
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const testing: any = await import(TESTING_MODULE);
  const workerMod: any = await import(WORKER_MODULE);
  const clientMod: any = await import(CLIENT_MODULE);
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const keyConfig = { TEMPORAL_PAYLOAD_KEY: options.payloadKey };
  const clientConverter = temporalClientDataConverter(keyConfig);
  const workerConverter = temporalWorkerDataConverter(keyConfig);
  const env = await testing.TestWorkflowEnvironment.createTimeSkipping({
    ...timeSkippingOptions(),
    ...(clientConverter === undefined ? {} : { client: { dataConverter: clientConverter } }),
  });
  const calls: string[] = [];
  const events: { type: string; payload: unknown }[] = [];
  let failStep = false;
  let runs = 0;
  const replied = (): Promise<unknown> => Promise.resolve({ kind: 'replied', replyEventId: 'R' });
  const step: StepControl = { impl: replied, inputs: [] };
  const send: SendControl = {
    impl: () => Promise.resolve({ status: 'sent', messageId: 'M', duplicate: false }),
    inputs: [],
  };
  const roster: Harness['roster'] = {};
  const turn: TurnControl = { impl: () => Promise.resolve(false), inputs: [] };
  const committed: Harness['committed'] = {};
  const cancelFailures: Harness['cancelFailures'] = { remaining: 0 };
  const control: HolderControl = { answers: [NO_CLIENT], reads: 0 };
  const expiry = newExpiryControl();
  const statusWaits: { status: string; resolve: () => void }[] = [];
  const holds = new Map<string, Promise<void>>();
  const failStatus = new Map<string, Error>();
  const onStatus = (status: string): Promise<void> => {
    for (const w of statusWaits.filter((x) => x.status === status)) w.resolve();
    const failure = failStatus.get(status);
    if (failure !== undefined) return Promise.reject(failure);
    return holds.get(status) ?? Promise.resolve();
  };
  const workerActs = {
    runAgentStep: (i: StepControl['inputs'][number]) => {
      calls.push('runAgentStep');
      step.inputs.push(i);
      return failStep ? Promise.reject(new Error('boom')) : step.impl(i);
    },
  };
  const workflowsPath = fileURLToPath(new URL('./task-workflow.ts', import.meta.url));
  const bundlerOptions = bundlerOptionsFor(options.turnWait !== false);
  const mk = (taskQueue: string, activities: object): unknown =>
    workerMod.Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath,
      activities,
      bundlerOptions,
      ...(workerConverter === undefined ? {} : { dataConverter: workerConverter }),
    });
  const [w1, w2] = (await Promise.all([
    mk(
      'agent-runtime',
      recordingActivities(
        calls,
        events,
        send,
        roster,
        turn,
        onStatus,
        committed,
        cancelFailures,
        control,
        expiry,
      ),
    ),
    ...(options.withWorker === false ? [] : [mk('agent-worker', workerActs)]),
  ])) as { run(): Promise<void>; shutdown(): void }[];
  const running = Promise.all([w1?.run(), w2?.run()]);
  return {
    step,
    roster,
    send,
    turn,
    control,
    expiry,
    statusSeen: (status) =>
      new Promise<void>((resolve) => {
        statusWaits.push({ status, resolve });
      }),
    holdStatus: (status) => {
      let release = (): void => undefined;
      holds.set(
        status,
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      return () => {
        holds.delete(status);
        release();
      };
    },
    failStatus,
    committed,
    cancelFailures,
    start: async (unattended = false, extra = {}) => {
      failStep = false;
      runs += 1;
      return env.workflowClient.start('taskWorkflow', {
        taskQueue: 'agent-runtime',
        workflowId: `wf-${String(runs)}`,
        args: [{ ...(unattended ? { ...input, unattended: true } : input), ...extra }],
      });
    },
    calls,
    events,
    run: (fail, unattended = false, extra = {}) => {
      failStep = fail;
      runs += 1;
      return env.workflowClient.execute('taskWorkflow', {
        taskQueue: 'agent-runtime',
        workflowId: `wf-${String(runs)}`,
        args: [{ ...(unattended ? { ...input, unattended: true } : input), ...extra }],
      });
    },
    replay: (history, workflowId) =>
      workerMod.Worker.runReplayHistory(
        {
          workflowsPath,
          ...(workerConverter === undefined ? {} : { dataConverter: workerConverter }),
        },
        history,
        workflowId,
      ),
    serverNow: () => env.currentTimeMs() as Promise<number>,
    signalPlain: (workflowId, name, arg) =>
      new clientMod.WorkflowClient({ connection: env.connection })
        .getHandle(workflowId)
        .signal(name, arg),
    close: async () => {
      w1?.shutdown();
      w2?.shutdown();
      await running;
      await env.teardown();
    },
  };
}
