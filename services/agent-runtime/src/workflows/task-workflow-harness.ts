/*
 * Temporal test harness for task-workflow.test.ts: a time-skipping environment with recording
 * activities. Test-only (excluded from the build).
 */
import { fileURLToPath } from 'node:url';
import type {
  RunContext,
  RuntimeActivities,
  SendAgentMessageInput,
} from '@magnet/runtime-contracts';
import type { DeliveryActivities } from '../delivery-types.js';
import type { ThreadTurnActivities } from '../thread-turn.js';
import { timeSkippingOptions } from '../__fixtures__/temporal.js';

/*
 * Needs a Temporal test server (binary download), so it only runs when
 * TEMPORAL_TEST_SERVER is set (CI sets it). @temporalio/testing is imported
 * dynamically. Each startHarness() call creates (and close() tears down) its own
 * time-skipping environment.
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

/** An origin channel: a task run with it delivers its reply, which shows as loadReplyText. */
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

interface Handle {
  signal(name: string, arg: unknown): Promise<void>;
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
  start(unattended?: boolean): Promise<Handle>;
  calls: string[];
  events: { type: string; payload: unknown }[];
  run(failStep: boolean, unattended?: boolean, extra?: object): Promise<unknown>;
  /** Replay a history against the current workflow code; rejects on non-determinism. */
  replay(history: unknown): Promise<void>;
  close(): Promise<void>;
}

function recordingActivities(
  calls: string[],
  events: { type: string; payload: unknown }[],
  send: SendControl,
  roster: Harness['roster'],
  turn: TurnControl,
): RuntimeActivities & Pick<DeliveryActivities, 'loadReplyText'> & ThreadTurnActivities {
  return {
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
    sendAgentMessage: (i) => {
      calls.push('sendAgentMessage');
      send.inputs.push(i);
      return send.impl(i) as ReturnType<RuntimeActivities['sendAgentMessage']>;
    },
    setTaskStatus: (i) => {
      calls.push(`status:${i.status}`);
      return Promise.resolve();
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
}

const TURN_WAIT_REQUEST = './turn-wait.js';
/** Stand-in for turn-wait.ts in a pre-turn-wait bundle: no patch marker, no activity. */
const NO_TURN_WAIT = 'var ({ waitForTurn: function () { return Promise.resolve(); } })';

type ExternalCallback = (err?: Error, result?: string) => void;

/** Bundler options that replace the turn wait with a no-op module. */
function withoutTurnWait(): object {
  const noTurnWait = ({ request }: { request?: string }, callback: ExternalCallback): void => {
    if (request === TURN_WAIT_REQUEST) callback(undefined, NO_TURN_WAIT);
    else callback();
  };
  return {
    webpackConfigHook: (config: { externals?: unknown }) => ({
      ...config,
      externals: [config.externals ?? [], noTurnWait].flat(),
    }),
  };
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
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
  const send: SendControl = {
    impl: () => Promise.resolve({ status: 'sent', messageId: 'M', duplicate: false }),
    inputs: [],
  };
  const roster: Harness['roster'] = {};
  const turn: TurnControl = { impl: () => Promise.resolve(false), inputs: [] };
  const workerActs = {
    runAgentStep: (i: {
      resume?: unknown;
      model?: unknown;
      unattended?: unknown;
      tools?: unknown;
      context?: unknown;
      attachments?: unknown;
    }) => {
      calls.push('runAgentStep');
      step.inputs.push(i);
      return failStep ? Promise.reject(new Error('boom')) : step.impl(i);
    },
  };
  const workflowsPath = fileURLToPath(new URL('./task-workflow.ts', import.meta.url));
  const bundlerOptions = options.turnWait === false ? withoutTurnWait() : undefined;
  const mk = (taskQueue: string, activities: object): unknown =>
    workerMod.Worker.create({
      connection: env.nativeConnection,
      taskQueue,
      workflowsPath,
      activities,
      ...(bundlerOptions === undefined ? {} : { bundlerOptions }),
    });
  const [w1, w2] = (await Promise.all([
    mk('agent-runtime', recordingActivities(calls, events, send, roster, turn)),
    ...(options.withWorker === false ? [] : [mk('agent-worker', workerActs)]),
  ])) as { run(): Promise<void>; shutdown(): void }[];
  const running = Promise.all([w1?.run(), w2?.run()]);
  return {
    step,
    roster,
    send,
    turn,
    start: async (unattended = false) => {
      failStep = false;
      runs += 1;
      return env.workflowClient.start('taskWorkflow', {
        taskQueue: 'agent-runtime',
        workflowId: `wf-${String(runs)}`,
        args: [unattended ? { ...input, unattended: true } : input],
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
    replay: (history) => workerMod.Worker.runReplayHistory({ workflowsPath }, history),
    close: async () => {
      w1?.shutdown();
      w2?.shutdown();
      await running;
      await env.teardown();
    },
  };
}
