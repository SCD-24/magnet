import { create } from '@bufbuild/protobuf';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { fakePool as sharedFakePool } from '@magnet/db/testing';
import { afterEach, beforeEach, vi } from 'vitest';
import type { Mock } from 'vitest';
import { createActivities } from './index.js';
import { TASK_ALIVE_INTERVAL_MS } from './step-events.js';
import type { ActivityDeps, GenerateRequest, GenerateResult } from './index.js';
import type { CancelSource } from './cancellation.js';
import type { ComputerClient } from '../computer/client.js';
import type { CloseSecretWindowsInput, ProposeInput } from '../guard/client.js';

export const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const tool: AgentTool = {
  modelName: 'echo',
  toolRef: 'echo@1:run',
  toolId: 't',
  version: 1,
  action: 'run',
  description: 'echoes',
  inputSchema: { type: 'object' },
  destination: 'dest',
  credentialHandle: 'cred',
};
export const base: RunAgentStepInput = {
  taskId: ID,
  userId: ID,
  agentId: ID,
  threadId: ID,
  userText: 'hi',
  instructions: 'x',
  modelClass: 'coordinator',
  context: { turns: [], memoryItems: [] },
  tools: [tool],
  definitionVersion: '3',
};

export const textRes = (text: string): GenerateResult => ({
  text,
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'end_turn',
});
export const useRes = (...names: string[]): GenerateResult => ({
  text: '',
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'tool_use',
  blocks: names.map((name, i) => ({
    block: { case: 'toolUse', value: { id: `u${i}`, name, inputJson: '{"a":1}' } },
  })),
});

const turnHandler = (sql: string): unknown[] =>
  sql.includes('INSERT INTO history.interaction_turn') ? [{ role: 'agent' }] : [];

/** Shared fake pool whose `INSERT INTO history.interaction_turn` answers a row, as the activities expect. */
export function fakePool() {
  const { pool, calls } = sharedFakePool({ handler: turnHandler });
  return { pool, queries: calls };
}

export type OutcomeInit = MessageInitShape<typeof ActionOutcomeSchema>;

/** A harness response: a model reply, or an error the gateway call fails with. */
export type Response = GenerateResult | Error;

/**
 * Deps to override, plus what the fake Guard answers GetGateMode with (default `off`) and what its
 * CloseSecretWindows does (default: closes 0 windows).
 */
export type HarnessExtra = Partial<ActivityDeps> & {
  gateMode?: () => Promise<string>;
  closeSecretWindows?: (input: CloseSecretWindowsInput) => Promise<number>;
};

export function harness(
  responses: Response[],
  outcomes: (OutcomeInit | Error)[],
  computer?: ComputerClient,
  {
    gateMode = () => Promise.resolve('off'),
    closeSecretWindows = () => Promise.resolve(0),
    ...extra
  }: HarnessExtra = {},
) {
  const { pool, queries } = fakePool();
  const requests: GenerateRequest[] = [];
  const proposed: ProposeInput[] = [];
  const closed: CloseSecretWindowsInput[] = [];
  let m = 0;
  let g = 0;
  let r = 0;
  const acts = createActivities({
    pool,
    newRequestId: () => `req${r++}`,
    model: {
      generate: (req) => {
        requests.push(structuredClone(req));
        const res = responses[Math.min(m++, responses.length - 1)] as Response;
        return res instanceof Error ? Promise.reject(res) : Promise.resolve(res);
      },
    },
    ...(computer === undefined ? {} : { computerClient: computer }),
    guardClientFor: () => ({
      proposeAction: (i) => {
        proposed.push(i);
        const o = outcomes[Math.min(g++, outcomes.length - 1)] ?? { outcome: Outcome.ALLOW };
        if (o instanceof Error) return Promise.reject(o);
        return Promise.resolve(create(ActionOutcomeSchema, o));
      },
      closeSecretWindows: (i) => {
        closed.push(i);
        return closeSecretWindows(i);
      },
      getGateMode: gateMode,
    }),
    // Last, so a test can replace (or unset) the default Guard client.
    ...extra,
  });
  return { acts, queries, requests, proposed, closed };
}

export const allow = (text: string): OutcomeInit => ({
  outcome: Outcome.ALLOW,
  result: new TextEncoder().encode(text),
});
/** A real ALLOW for a runtime tool: the Guard also returns a decision id and an execution token. */
export const decided = (text: string): OutcomeInit => ({
  ...allow(text),
  decisionId: 'dec1',
  executionToken: 'tok1',
});
export const ask = (approvalId: string): OutcomeInit => ({ outcome: Outcome.ASK, approvalId });

/** A cancel source the test trips by hand, as a workflow cancel reaching the activity would. */
export function cancelSwitch() {
  const abort = new AbortController();
  const source: CancelSource = { signal: abort.signal, requested: () => abort.signal.aborted };
  return { source, deps: { cancelSource: () => source }, cancel: () => abort.abort() };
}

const SECOND_MS = 1000;
const WINDOW_MS = 60 * SECOND_MS;
type Recorded = { queries: { sql: string; params: unknown[] }[] };
const later = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
const alive = (h: Recorded) => h.queries.filter((q) => q.sql.includes("pg_notify('task_alive'"));

/** Narrows a step result to `awaiting_approval`, failing the test otherwise. */
export function awaiting(res: StepResult) {
  if (res.kind !== 'awaiting_approval') throw new Error('expected awaiting_approval');
  return res;
}

/** Helpers for the `task_alive` liveness-ping tests; all timing runs on the test's fake timers. */
export const liveness = {
  /** Registers hooks that run each test in the enclosing `describe` on fake timers. */
  useFakeClock() {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });
  },
  /** One second, in ms. */
  SECOND_MS,
  /** The longest span a running step may go without a `task_alive` notify. */
  WINDOW_MS,
  /** The `task_alive` notify queries a harness pool has recorded. */
  alive,
  /** Every INSERT into the event log a harness pool has recorded; a healthy step writes none while its model call is in flight. */
  eventInserts: (h: Recorded) =>
    h.queries.filter((q) => q.sql.includes('INSERT INTO event_log.event')),
  /** The pings a step sends `elapsedMs` after it starts: one at once, then one per interval. */
  expectedPings: (elapsedMs: number) => 1 + Math.floor(elapsedMs / TASK_ALIVE_INTERVAL_MS),
  /** `n` queries, each exactly the pg_notify statement carrying only the step's user and task ids. */
  pings: (n: number) =>
    Array.from({ length: n }, () => ({
      sql: "SELECT pg_notify('task_alive', $1)",
      params: [JSON.stringify({ user_id: base.userId, task_id: base.taskId })],
    })),
  /** Deps whose model takes `ms` to answer with a text reply. */
  slowModel: (ms: number): HarnessExtra => ({
    model: { generate: () => later(ms, textRes('x')) },
  }),
  /** Deps whose Guard takes `ms` to allow a proposal, so a tool round runs long. */
  slowGuard: (ms: number): HarnessExtra => ({
    guardClientFor: () => ({
      proposeAction: () => later(ms, create(ActionOutcomeSchema, allow('ok'))),
      closeSecretWindows: () => Promise.resolve(0),
      getGateMode: () => Promise.resolve('off'),
    }),
  }),
  /** Starts a step whose model call takes `ms`, returning its harness and the running step. */
  startSlowStep(ms: number) {
    const h = harness([], [], undefined, liveness.slowModel(ms));
    return { h, run: h.acts.runAgentStep(base) };
  },
  /** A harness whose first model call outlasts `ms` because the Guard is slow; the step then replies. */
  slowToolRound: (ms: number) =>
    harness([useRes('echo'), textRes('done')], [], undefined, liveness.slowGuard(ms)),
  /** Runs one step to its end (a thrown error is swallowed) and returns its harness. */
  async endedStep(response: Response) {
    const h = harness([response], []);
    await h.acts.runAgentStep(base).catch(() => undefined);
    return h;
  },
  /** A harness whose `pg_notify` fails while turn inserts still answer a row, with its warn spy. */
  notifyFailingStep(): { h: ReturnType<typeof harness>; warn: Mock } {
    const warn = vi.fn();
    const pool = sharedFakePool({
      handler: (sql) => (sql.includes('pg_notify') ? new Error('notify down') : turnHandler(sql)),
    }).pool;
    return { h: harness([textRes('x')], [], undefined, { pool, logger: { warn } }), warn };
  },
  /** Advances fake time one window at a time, returning how many pings each window added, then lets pending work settle. */
  async pingsPerWindow(h: Recorded, windows: number): Promise<number[]> {
    const added: number[] = [];
    for (let w = 0; w < windows; w++) {
      const before = alive(h).length;
      await vi.advanceTimersByTimeAsync(WINDOW_MS);
      added.push(alive(h).length - before);
    }
    await vi.advanceTimersByTimeAsync(0);
    return added;
  },
};
