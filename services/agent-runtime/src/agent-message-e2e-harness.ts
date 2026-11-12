/*
 * Building blocks of the agent-to-agent messaging E2E that do not need a database:
 * a Policy Guard stub, a registry `Agents` stub, a Temporal test environment running the real
 * `taskWorkflow` with stub activities, and polling/draining helpers. The DB-facing half lives in
 * packages/integration-tests/src/agent-runtime/agent-message-e2e-db-harness.ts.
 * Never imported by production code (excluded from the build).
 */
import { fileURLToPath } from 'node:url';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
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
import type pg from 'pg';
import { ulid } from 'ulid';
import type { MessageProposal } from './agent-message.js';
import { timeSkippingOptions } from './__fixtures__/temporal.js';
import type { ChannelTaskInput } from './delivery-types.js';
import type { AgentsClient, WorkflowStarter } from './routing.js';
import { repliesWith } from './agent-message-e2e-steps-harness.js';
import type { StepScript } from './agent-message-e2e-steps-harness.js';
import type { Subscriber } from './subscriber.js';

/* ------------------------------------------------------------------ polling / draining */

/** Options of {@link waitFor}. */
export interface WaitForOptions {
  /** Give up (and throw) after this many ms of real time. Default 20_000. */
  timeoutMs?: number;
  /** Delay between probes in ms. Default 50. */
  intervalMs?: number;
  /** Included in the timeout error. */
  what?: string;
}

/**
 * Poll `probe` until it returns a truthy value (returned) or the timeout elapses (throws).
 * Real time, intended for DB/Temporal state that settles asynchronously.
 */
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

/**
 * Drain every subscriber (concurrently) repeatedly until `fingerprint()` is unchanged by a full
 * pass, i.e. until no subscriber produced new work (a delivered message creates a task whose
 * workflow may send further events). `fingerprint` should summarise observable DB state,
 * e.g. counts of agent_message rows, tasks and events.
 * @returns the number of passes run.
 */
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

/* ------------------------------------------------------------------ Policy Guard stub */

/** What the guard stub answers for a proposal. */
export type GuardDecision = 'allow' | 'ask' | 'deny';

/** Options of {@link createGuardStub}. */
export interface GuardStubOptions {
  /** Decision per proposal; defaults to always 'allow'. An 'ask' for a request id that was {@link GuardStub.approve}d answers ALLOW. */
  decide?: (req: MessageProposal) => GuardDecision;
}

/** In-process Policy Guard implementing the `guard` dependency of `createSendAgentMessage`. */
export interface GuardStub {
  proposeAction(req: MessageProposal): Promise<ActionOutcome>;
  /** Every proposal received, in order (a retried request id appears once per call). */
  readonly calls: MessageProposal[];
  /** Number of proposals received: assert `0` for "the guard was never called". */
  readonly callCount: number;
  /** Approval ids handed out with ASK outcomes (deterministic: `approval-<requestId>`). */
  readonly asked: string[];
  /** Approve an approval id: later proposals with its request id are ALLOWed. */
  approve(approvalId: string): void;
  /** Forget calls, asked ids and approvals. */
  reset(): void;
}

/** Approval id the stub issues for a request id. */
export const approvalIdFor = (requestId: string): string => `approval-${requestId}`;

const outcome = (o: Outcome, approvalId = '', reason = ''): ActionOutcome =>
  ({ outcome: o, approvalId, reason }) as ActionOutcome;

/**
 * Build a guard stub. Default: ALLOW everything. `createGuardStub({ decide: () => 'ask' })` is the
 * ASK-then-approve case: the first proposal of a request returns ASK with an approval id; after
 * `approve(id)` (and the workflow's retry under the same request id) it answers ALLOW.
 */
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

/* ------------------------------------------------------------------ registry Agents stub */

const notFound = (what: string): ConnectError =>
  new ConnectError(`${what} not found`, Code.NotFound);

/**
 * `Agents` client backed by the real registry.agent / registry.handle / registry."user" rows
 * (read through `admin`, under the requested user's RLS context, so a handle or id of another
 * tenant is NotFound exactly like the real registry).
 * @param admin - pool connected as the migrator/admin role.
 * @param scopeUserIds - when given, users outside the set always get NotFound. Use the fixture
 *   users so subscribers on a shared database never route other tests' leftover events.
 */
export function createRegistryAgents(
  admin: pg.Pool,
  scopeUserIds?: readonly string[],
): AgentsClient {
  type Row = { id: string | null; definitionVersion?: string | null; handle?: string | null };
  const one = async (userId: string, sql: string, params: string[], what: string) => {
    if (scopeUserIds !== undefined && !scopeUserIds.includes(userId)) throw notFound(what);
    const rows = await withUserContext(admin, userId, async (c) => {
      const res = await c.query<Row>(sql, params);
      return res.rows;
    });
    const id = rows[0]?.id;
    if (id === undefined || id === null) throw notFound(what);
    const version = rows[0]?.definitionVersion;
    const handle = rows[0]?.handle;
    return { id, definitionVersion: version ?? undefined, handle: handle ?? undefined };
  };
  return {
    getAgent: (r) =>
      one(
        r.userId,
        'SELECT id, handle, active_definition_version::text AS "definitionVersion" FROM registry.agent WHERE id = $1 AND owner_id = $2',
        [r.agentId, r.userId],
        'agent',
      ),
    resolveHandle: (r) =>
      one(
        r.userId,
        `SELECT agent_id AS id FROM registry.handle WHERE handle = $1 AND owner_id = $2 AND state = 'active'`,
        [r.handle, r.userId],
        'handle',
      ),
    getDefaultAgent: (r) =>
      one(
        r.userId,
        'SELECT default_agent_id AS id FROM registry."user" WHERE id = $1',
        [r.userId],
        'default agent',
      ),
  };
}

export * from './agent-message-e2e-steps-harness.js';

/* ------------------------------------------------------------------ Temporal test env */

/** Everything the stub activities observed. */
export interface RuntimeRecord {
  /** Every sendAgentMessage activity invocation (retries included) and its result. */
  sends: { input: SendAgentMessageInput; result: SendAgentMessageResult }[];
  /** Every runAgentStep input (the sender's `resume` shows the tool results it got back). */
  steps: RunAgentStepInput[];
  /** setTaskStatus calls in order. */
  statuses: { taskId: string; status: string }[];
  /** appendTaskEvent calls in order. */
  events: { taskId: string; type: string }[];
  /** Workflow starts the server ACCEPTED via {@link E2eTemporal.temporal}, in order (one per execution). */
  starts: StartRecord[];
  /**
   * Start attempts rejected as duplicates. Drains re-read the cursor lookback window and
   * re-attempt already-routed starts on purpose (crash healing); REJECT_DUPLICATE no-ops them.
   */
  rejectedStarts: StartRecord[];
}

/** One workflow start (attempt) seen by the test starter. */
export interface StartRecord {
  workflowId: string;
  taskId: string;
  userId: string;
  ownerAgentId: string;
}

/** Options of {@link startE2eTemporal}. */
export interface E2eTemporalOptions {
  /** The real send activity (see `createSendAgentMessage`), or a wrapper of it. */
  sendAgentMessage: (input: SendAgentMessageInput) => Promise<SendAgentMessageResult>;
  /** Behaviour of runAgentStep; default replies at once. */
  runAgentStep?: StepScript;
  /** Persist task status; default only records it. */
  setTaskStatus?: (input: { userId: string; taskId: string; status: string }) => Promise<void>;
  /** Workflow starts for users outside this set are dropped (shared-DB safety). Default: all. */
  allowedUserIds?: readonly string[];
}

/** A running Temporal test server with a worker pair serving the real `taskWorkflow`. */
export interface E2eTemporal {
  env: TestWorkflowEnvironment;
  /** Pass as `temporal` to the subscribers; records starts and honours `allowedUserIds`. */
  temporal: WorkflowStarter;
  record: RuntimeRecord;
  /** Replace the runAgentStep script mid-test. */
  setStep(script: StepScript): void;
  /** Signal approvalResolved to a task's workflow. */
  resolveApproval(taskId: string, approvalId: string, approved: boolean): Promise<void>;
  /** Resolve with the workflow result, or reject if it failed. */
  result(taskId: string): Promise<unknown>;
  /** Executions of `workflowIdFor(taskId)` known to the server (0 if never started). */
  countExecutions(taskId: string): Promise<number>;
  /** Shut the workers down and tear the server down. */
  close(): Promise<void>;
}

const WORKFLOWS_PATH = fileURLToPath(new URL('./workflows/task-workflow.ts', import.meta.url));

/**
 * Start a time-skipping Temporal test server (needs TEMPORAL_TEST_SERVER, see
 * `temporalEnabled`) and two workers: the real `taskWorkflow` with stub activities on the
 * agent-runtime queue (the given `sendAgentMessage` is the real DB-backed one) and the scripted
 * `runAgentStep` on the agent-worker queue.
 */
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

/**
 * Number of workflow executions with id `workflowIdFor(taskId)`: visibility list when the test
 * server supports it, else `describe` (0 or 1: start uses REJECT_DUPLICATE so more is impossible).
 * For "no second workflow was started" assertions prefer `record.starts` filtered by taskId.
 */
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
