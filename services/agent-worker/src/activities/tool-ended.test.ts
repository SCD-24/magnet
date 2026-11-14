import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import {
  CONTROL_HELD_CLASS,
  CONTROL_HELD_REASON,
  CONTROL_STILL_HELD_TEXT,
  EVENT_TYPES,
  toolOutcomePayloadSchema,
  WORKER_FAILURE_TYPES,
} from '@magnet/runtime-contracts';
import type { PendingToolUse } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import type { ComputerClient } from '../computer/client.js';
import type { GuardClient } from '../guard/client.js';
import { computerTool } from './step-computer-harness.js';
import { resumePending, runToolUses } from './tools.js';
import type { ToolContext, ToolUseBlock } from './tools.js';

const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01BX5ZZKBKACTAV9WEVGEMMVRZ';
/** Request id a suspended step carries for its pending call. */
const PENDING_ID = '01HZ3NDEKTSV4RRFFQ69G5FAZ0';
const use = { type: 'tool_use', id: 'u1', name: 'computer_click', input: { x: 1 } } as ToolUseBlock;
const pending: PendingToolUse = {
  ...{ toolUseId: 'u1', modelName: 'computer_click' },
  input: { x: 1 },
  requestId: PENDING_ID,
};

type Answer = MessageInitShape<typeof ActionOutcomeSchema> | (() => never);
let warn: ReturnType<typeof vi.fn>;

/** A step whose Guard answers `answer` (or throws it) and whose runtime is `computer`. */
function stepCtx(answer: Answer, computer?: ComputerClient): ToolContext {
  const proposeAction = () => Promise.resolve(create(ActionOutcomeSchema, answer as object));
  const guardFor = typeof answer === 'function' ? answer : () => ({ proposeAction });
  return {
    ...{ taskId: TASK, userId: AGENT, agentId: AGENT, definitionVersion: 'v1' },
    ...{ tools: [computerTool], computer, newRequestId: () => TASK, taint: ['web'] },
    guardFor: guardFor as unknown as () => GuardClient,
    pool: {} as pg.Pool,
    gateEnforced: () => Promise.resolve(false),
    logger: { warn },
  } as ToolContext;
}

/** A runtime that refuses every computer action with `reason`. */
function refusing(reason: string): ComputerClient {
  return {
    executeComputerAction: () => Promise.reject(new ConnectError(reason, Code.FailedPrecondition)),
    executeFileAction: () => Promise.reject(new Error('unexpected executeFileAction')),
  };
}

/** The tool.started and tool.outcome rows inserted so far, in insert order. */
function events(): { type: unknown; payload: Record<string, unknown> }[] {
  return mocks.query.mock.calls.map(([, params]) => {
    const p = params as unknown[];
    return { type: p[3], payload: JSON.parse(p[4] as string) as Record<string, unknown> };
  });
}

/** Exactly one tool.started then one tool.outcome with `status` and `errorClass`, same requestId. */
function expectStartedThenEnded(status: string, errorClass: string): void {
  const rows = events();
  expect(rows.map((e) => e.type)).toEqual([EVENT_TYPES.toolStarted, EVENT_TYPES.toolOutcome]);
  const [started, outcome] = rows;
  expect(outcome!.payload).toMatchObject({ status, errorClass, selfReported: true });
  expect(outcome!.payload.requestId).toBe(started!.payload.requestId);
  expect(toolOutcomePayloadSchema.safeParse(outcome!.payload).success).toBe(true);
  expect(warn.mock.calls.map(([, msg]) => msg)).not.toContainEqual(
    expect.stringMatching(/record_failed$/),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  warn = vi.fn();
  mocks.query.mockResolvedValue({ rows: [] });
});

describe('terminal tool.outcome of a started call that never ran', () => {
  it('ends a call the Guard could not be reached for as guard_unavailable', async () => {
    const svid = ApplicationFailure.nonRetryable('no svid', WORKER_FAILURE_TYPES.missingAgentSvid);
    await runToolUses(
      stepCtx(() => {
        throw svid;
      }),
      [use],
    );
    expectStartedThenEnded('error', 'not_run:guard_unavailable');
  });

  it('ends an ASK without an approval as approval_unavailable', async () => {
    await runToolUses(stepCtx({ outcome: Outcome.ASK, approvalId: '' }), [use]);
    expectStartedThenEnded('error', 'not_run:approval_unavailable');
  });

  it('ends an ALLOWed computer action without a runtime as not_configured', async () => {
    await runToolUses(stepCtx({ outcome: Outcome.ALLOW, decisionId: TASK }), [use]);
    expectStartedThenEnded('error', 'not_run:not_configured');
  });

  it('ends an action the runtime refuses as refused', async () => {
    const ctx = stepCtx({ outcome: Outcome.ALLOW, decisionId: TASK }, refusing('decision_used'));
    await runToolUses(ctx, [use]);
    expectStartedThenEnded('error', 'not_run:refused');
  });

  it('ends an action the user took control from as control_held and waits', async () => {
    const ctx = stepCtx({ outcome: Outcome.ALLOW }, refusing(CONTROL_HELD_REASON));
    const batch = await runToolUses(ctx, [use]);
    expect(batch.pending[0]?.awaitControl).toBe(true);
    expectStartedThenEnded('error', CONTROL_HELD_CLASS);
  });

  it('writes nothing for a BLOCK, whose tool.outcome the Guard appends', async () => {
    await runToolUses(stepCtx({ outcome: Outcome.BLOCK, reason: 'policy' }), [use]);
    expect(events().map((e) => e.type)).toEqual([EVENT_TYPES.toolStarted]);
  });
});

describe('resuming a pending call', () => {
  it.each([
    ['denied', { outcome: Outcome.DENY }, 'not_run:approval_denied'],
    ['expired', { outcome: Outcome.EXPIRED }, 'not_run:approval_expired'],
    ['expired', { outcome: Outcome.ASK, approvalId: 'ap1' }, 'not_run:approval_timeout'],
  ])('ends the call as %s (%s) without a second tool.started', async (status, answer, cls) => {
    await resumePending(stepCtx(answer), [pending]);
    const rows = events();
    expect(rows.map((e) => e.type)).toEqual([EVENT_TYPES.toolOutcome]);
    expect(rows[0]!.payload).toMatchObject({ requestId: PENDING_ID, status, errorClass: cls });
  });

  it('writes one tool.started and one tool.outcome across the ASK and its resume', async () => {
    const batch = await runToolUses(stepCtx({ outcome: Outcome.ASK, approvalId: 'ap1' }), [use]);
    expect(events().map((e) => e.type)).toEqual([EVENT_TYPES.toolStarted]);
    await resumePending(stepCtx({ outcome: Outcome.ALLOW }), batch.pending);
    expectStartedThenEnded('error', 'not_run:not_configured');
  });

  it('answers a parked control call without proposing it or appending a tool.outcome', async () => {
    const waiting = { ...pending, awaitControl: true };
    const proposed = vi.fn(() => {
      throw new Error('proposed');
    });
    const results = await resumePending(stepCtx(proposed), [waiting], 'held');
    expect(proposed).not.toHaveBeenCalled();
    expect(events()).toEqual([]);
    expect(results).toEqual([
      { type: 'tool_result', toolUseId: 'u1', content: CONTROL_STILL_HELD_TEXT, isError: true },
    ]);
  });

  it('parks an approved call the runtime refuses for control, recording control_held once', async () => {
    const parked: PendingToolUse[] = [];
    const ctx = stepCtx({ outcome: Outcome.ALLOW }, refusing(CONTROL_HELD_REASON));
    expect(await resumePending(ctx, [pending], undefined, parked)).toEqual([]);
    expect(parked).toEqual([{ ...pending, awaitControl: true }]);
    const rows = events();
    expect(rows.map((e) => e.type)).toEqual([EVENT_TYPES.toolOutcome]);
    const cls = CONTROL_HELD_CLASS;
    expect(rows[0]!.payload).toMatchObject({ requestId: PENDING_ID, errorClass: cls });
  });
});
