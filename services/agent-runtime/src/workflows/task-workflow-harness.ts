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
import { localServerOptions, timeSkippingOptions } from '../__fixtures__/temporal.js';
import type { ControlHolder } from './control-wait.js';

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

interface TurnControl {
  impl: () => Promise<boolean>;
  inputs: { userId: string; taskId: string }[];
}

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
  roster: Pick<RunContext, 'self' | 'teammates'>;
  send: SendControl;
  turn: TurnControl;
  control: HolderControl;
  expiry: ExpiryControl;
  statusSeen(status: string): Promise<void>;
  holdStatus(status: string): () => void;
  failStatus: Map<string, Error>;
  committed: { end?: TaskCancelOutcome };
  cancelFailures: { remaining: number };
  start(unattended?: boolean, extra?: object): Promise<Handle>;
  calls: string[];
  events: { type: string; payload: unknown }[];
  run(failStep: boolean, unattended?: boolean, extra?: object): Promise<unknown>;
  replay(history: unknown, workflowId?: string): Promise<void>;
  serverNow(): Promise<number>;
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
    mustWaitForTurn: (i) => {
      turn.inputs.push(i);
      return turn.impl();
    },
    loadReplyText: () => {
      calls.push('loadReplyText');
      return Promise.resolve('reply');
    },
    threadArchived: () => Promise.resolve(false),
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
    readControlHolder: () => {
      control.reads += 1;
      const answer = control.answers.length > 1 ? control.answers.shift() : control.answers[0];
      return Promise.resolve(answer ?? NO_CLIENT);
    },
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

export interface HarnessOptions {
  withWorker?: boolean;
  turnWait?: boolean;
  payloadKey?: string;
  server?: 'time-skipping' | 'local';
}

const TURN_WAIT_REQUEST = './turn-wait.js';
const NO_TURN_WAIT = 'var ({ waitForTurn: function () { return Promise.resolve(); } })';
const CANCEL_RETRY_REQUEST = './task-cancel-retry.js';
const FAST_CANCEL_RETRY =
  "var ({ CANCEL_RECORD_INITIAL_INTERVAL: '10ms', CANCEL_RECORD_MAXIMUM_INTERVAL: '10ms' })";

type ExternalCallback = (err?: Error, result?: string) => void;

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
  const clientOptions =
    clientConverter === undefined ? {} : { client: { dataConverter: clientConverter } };
  const env =
    options.server === 'local'
      ? await testing.TestWorkflowEnvironment.createLocal({
          ...localServerOptions(),
          ...clientOptions,
        })
      : await testing.TestWorkflowEnvironment.createTimeSkipping({
          ...timeSkippingOptions(),
          ...clientOptions,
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
