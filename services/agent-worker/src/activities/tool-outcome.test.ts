import { create } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import {
  EVENT_TYPES,
  toolOutcomePayloadSchema,
  toolStartedPayloadSchema,
} from '@magnet/runtime-contracts';
import { CancelledFailure } from '@temporalio/activity';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn(), insert: vi.fn(), list: vi.fn() }));
vi.mock('@magnet/db', () => ({
  insertSecretRequest: mocks.insert,
  listActiveHostSecrets: () => Promise.resolve([]),
  listUserSecrets: mocks.list,
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import type { GuardClient } from '../guard/client.js';
import { recordToolOutcome, recordToolStarted, startOrStop } from './tool-outcome.js';
import { resumePending, runToolUses } from './tools.js';
import type { Call, ToolContext, ToolResultBlock } from './tools.js';

const ULID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_B = '01BX5ZZKBKACTAV9WEVGEMMVRZ';
/** The Guard request id passed in; ctx.newRequestId returns ULID_A, so a match proves it was used. */
const GUARD_REQUEST_ID = '01HZ3NDEKTSV4RRFFQ69G5FAZ0';
const SECRET_INPUT = { path: '/home/secret-value', token: 'hunter2' };
const tool = { toolRef: 'files@1', action: 'read' };
const call: Call = { toolUseId: 'tu_1', modelName: 'files_read', input: SECRET_INPUT };
const settled: ToolResultBlock = {
  type: 'tool_result',
  toolUseId: 'tu_1',
  content: 'action not permitted (DENY): policy',
  isError: true,
};

/** A cancel source the test trips by hand. */
function cancelSwitch() {
  const abort = new AbortController();
  return {
    source: { signal: abort.signal, requested: () => abort.signal.aborted },
    cancel: () => abort.abort(),
  };
}

let logger: { warn: ReturnType<typeof vi.fn> };
let ctx: ToolContext;

beforeEach(() => {
  vi.resetAllMocks();
  logger = { warn: vi.fn() };
  ctx = {
    pool: {} as pg.Pool,
    userId: ULID_B,
    agentId: ULID_A,
    taskId: ULID_B,
    newRequestId: () => ULID_A,
    taint: ['web'],
    logger,
  } as unknown as ToolContext;
});

describe('recordToolOutcome', () => {
  it('inserts a tool.outcome row whose payload validates against the contract', async () => {
    mocks.query.mockResolvedValue({ rows: [] });
    await recordToolOutcome(ctx, tool, call, settled, 42, GUARD_REQUEST_ID);
    const [, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(params[3]).toBe(EVENT_TYPES.toolOutcome);
    expect(params.slice(5)).toEqual([ULID_B, 'agent-worker', 'untrusted']);
    const payload = JSON.parse(params[4] as string);
    expect(toolOutcomePayloadSchema.safeParse(payload).success).toBe(true);
    expect(payload).toMatchObject({
      requestId: GUARD_REQUEST_ID,
      status: 'error',
      errorClass: 'error:action',
      taint: ['web'],
      durationMs: 42,
      selfReported: true,
      callShape: { tool: 'files@1', names: ['path', 'token'] },
    });
  });

  it('swallows a pool failure and logs a warn that carries no values', async () => {
    mocks.query.mockRejectedValue(new Error('insert failed for /home/secret-value'));
    await expect(
      recordToolOutcome(ctx, tool, call, settled, 1, GUARD_REQUEST_ID),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Error', toolRef: 'files@1' }),
      'tool_outcome.record_failed',
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-value');
  });

  it('never writes argument values into the inserted payload', async () => {
    mocks.query.mockResolvedValue({ rows: [] });
    await recordToolOutcome(ctx, tool, call, settled, 1, GUARD_REQUEST_ID);
    const [, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(params[4]).not.toContain('hunter2');
    expect(params[4]).not.toContain('secret-value');
  });
});

/** Payloads of the event_log rows inserted so far, in insert order, with their type. */
function insertedEvents(): { type: unknown; payload: Record<string, unknown> }[] {
  return mocks.query.mock.calls
    .filter(([sql]) => typeof sql === 'string' && sql.includes('event_log.event'))
    .map(([, params]) => {
      const p = params as unknown[];
      return { type: p[3], payload: JSON.parse(p[4] as string) as Record<string, unknown> };
    });
}

/** The serialized and parsed tool.started payload a call of `toolRef` inserts as it starts. */
async function startedRow(toolRef: string, input: unknown) {
  mocks.query.mockResolvedValue({ rows: [] });
  const [, action = ''] = toolRef.split(':');
  const a = { tool: { toolRef, action }, call: { ...call, input }, requestId: GUARD_REQUEST_ID };
  await startOrStop(ctx, a, false);
  const [, params] = mocks.query.mock.calls.at(-1) as [string, unknown[]];
  const json = params[4] as string;
  const payload = toolStartedPayloadSchema.parse(JSON.parse(json));
  return { json, payload };
}

describe('recordToolStarted', () => {
  it('inserts a tool.started row with the request id and no target for an unknown tool', async () => {
    mocks.query.mockResolvedValue({ rows: [] });
    await recordToolStarted(ctx, tool, GUARD_REQUEST_ID, SECRET_INPUT);
    const [, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(params[3]).toBe(EVENT_TYPES.toolStarted);
    expect(params.slice(5)).toEqual([ULID_B, 'agent-worker', 'untrusted']);
    const payload = JSON.parse(params[4] as string);
    expect(toolStartedPayloadSchema.safeParse(payload).success).toBe(true);
    expect(payload).toEqual({
      ...{ taskId: ULID_B, agentId: ULID_A, toolRef: 'files@1', action: 'read' },
      requestId: GUARD_REQUEST_ID,
    });
  });

  it('swallows a pool failure and logs a warn', async () => {
    mocks.query.mockRejectedValue(new Error('insert failed'));
    const run = recordToolStarted(ctx, tool, GUARD_REQUEST_ID, SECRET_INPUT);
    await expect(run).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Error', toolRef: 'files@1' }),
      'tool_started.record_failed',
    );
  });

  it.each([
    [
      'files@1:write',
      { path: '/w/a.txt', content: 'LEAK-content' },
      { kind: 'path', value: '/w/a.txt' },
    ],
    [
      'files@1:edit',
      { path: '/w/a.txt', old_string: 'LEAK-old', new_string: 'LEAK-new' },
      { kind: 'path', value: '/w/a.txt' },
    ],
    ['computer@1:type', { text: 'LEAK-typed' }, { kind: 'text_length', value: '10 characters' }],
    [
      'web_fetch@1:fetch',
      { url: 'https://LEAK-user:LEAK-pass@example.com/p?q=LEAK-query#LEAK-fragment' },
      { kind: 'url', value: 'https://example.com/p' },
    ],
    [
      'computer@1:exec',
      { command: 'API_TOKEN=LEAK-fake-secret make deploy' },
      { kind: 'command', value: 'API_TOKEN=***' },
    ],
  ])('records only the target of %s', async (toolRef, input, target) => {
    const { json, payload } = await startedRow(toolRef, input);
    expect(payload.target).toEqual(target);
    expect(json).not.toContain('LEAK');
  });

  it('omits the target key for an unknown tool', async () => {
    const { json, payload } = await startedRow('mail@1:send', { path: 'LEAK-path' });
    expect(payload).not.toHaveProperty('target');
    expect(json).not.toContain('LEAK');
  });

  it('replaces NUL and lone surrogates, which jsonb rejects, and keeps whole pairs', async () => {
    const { payload } = await startedRow('files@1:read', { path: 'a\0b\uD800c\uDC00d\u{1F600}' });
    expect(payload.target?.value).toBe('a\uFFFDb\uFFFDc\uFFFDd\u{1F600}');
  });
});

describe('runToolUses tool.started', () => {
  const secretsTool = {
    ...{ modelName: 'secrets_request', toolRef: 'secrets@1:request', toolId: 'secrets' },
    ...{ version: 1, action: 'request', description: 'asks', inputSchema: { type: 'object' } },
    ...{ destination: 'internal:secrets', credentialHandle: '' },
  };
  const input = { name: 'github', host: 'api.github.com', scheme: 'bearer', reason: 'read repos' };

  function stepCtx(outcome: Outcome, proposeAction = vi.fn()): ToolContext {
    proposeAction.mockResolvedValue(create(ActionOutcomeSchema, { outcome, decisionId: 'd1' }));
    return {
      ...ctx,
      ...{ definitionVersion: 'v1', tools: [secretsTool] },
      guardFor: () => ({ proposeAction }) as unknown as GuardClient,
      gateEnforced: () => Promise.resolve(false),
    } as ToolContext;
  }

  it('writes tool.started before the tool runs and its tool.outcome, with the same requestId', async () => {
    mocks.query.mockResolvedValue({ rows: [] });
    mocks.list.mockResolvedValue([]);
    mocks.insert.mockResolvedValue({ ...input, id: 'row-1', status: 'pending' });
    const proposeAction = vi.fn();
    const use = { type: 'tool_use', id: 'u1', name: 'secrets_request', input } as const;
    await runToolUses(stepCtx(Outcome.ALLOW, proposeAction), [use]);
    const events = insertedEvents();
    expect(events.map((e) => e.type)).toEqual([EVENT_TYPES.toolStarted, EVENT_TYPES.toolOutcome]);
    const [started, outcome] = events;
    expect(started!.payload.requestId).toBe(outcome!.payload.requestId);
    expect(started!.payload.requestId).toBe(proposeAction.mock.calls[0]![0].requestId);
    expect(mocks.query.mock.invocationCallOrder[0]).toBeLessThan(
      proposeAction.mock.invocationCallOrder[0]!,
    );
  });

  it('writes tool.started for a call the Guard blocks', async () => {
    mocks.query.mockResolvedValue({ rows: [] });
    const use = { type: 'tool_use', id: 'u1', name: 'secrets_request', input } as const;
    await runToolUses(stepCtx(Outcome.BLOCK), [use]);
    expect(insertedEvents().map((e) => e.type)).toEqual([EVENT_TYPES.toolStarted]);
  });

  it('cancelled mid-round: the running call keeps its real outcome, the next is cancelled', async () => {
    mocks.query.mockResolvedValue({ rows: [] });
    mocks.list.mockResolvedValue([]);
    mocks.insert.mockResolvedValue({ ...input, id: 'row-1', status: 'pending' });
    const c = cancelSwitch();
    const ctx = { ...stepCtx(Outcome.ALLOW), cancel: c.source };
    const proposeAction = vi.fn(() => {
      c.cancel();
      return Promise.resolve(create(ActionOutcomeSchema, { outcome: Outcome.ALLOW }));
    });
    ctx.guardFor = () => ({ proposeAction }) as unknown as GuardClient;
    const use = (id: string) => ({ type: 'tool_use', id, name: 'secrets_request', input }) as const;
    const run = runToolUses(ctx, [use('u1'), use('u2'), use('u3')]);
    await expect(run).rejects.toBeInstanceOf(CancelledFailure);
    expect(proposeAction).toHaveBeenCalledTimes(1);
    const events = insertedEvents().map((e) => [e.type, e.payload.status]);
    expect(events).toEqual([
      [EVENT_TYPES.toolStarted, undefined],
      [EVENT_TYPES.toolOutcome, 'ok'],
      [EVENT_TYPES.toolStarted, undefined],
      [EVENT_TYPES.toolOutcome, 'cancelled'],
    ]);
  });

  it('cancelled before a resume: every approved call left is cancelled, none proposed', async () => {
    mocks.query.mockResolvedValue({ rows: [] });
    const c = cancelSwitch();
    c.cancel();
    const proposeAction = vi.fn();
    const ctx = { ...stepCtx(Outcome.ALLOW, proposeAction), cancel: c.source };
    const approved = (requestId: string) => ({
      ...{ toolUseId: requestId, modelName: 'secrets_request', input, requestId },
    });
    const run = resumePending(ctx, [approved(ULID_A), approved(ULID_B)]);
    await expect(run).rejects.toBeInstanceOf(CancelledFailure);
    expect(proposeAction).not.toHaveBeenCalled();
    const events = insertedEvents();
    expect(events.map((e) => [e.type, e.payload.status, e.payload.requestId])).toEqual([
      [EVENT_TYPES.toolOutcome, 'cancelled', ULID_A],
      [EVENT_TYPES.toolOutcome, 'cancelled', ULID_B],
    ]);
    for (const e of events)
      expect(toolOutcomePayloadSchema.safeParse(e.payload).success).toBe(true);
  });
  it('cancelled while resuming an approval: approvals left are cancelled, a parked call gets no row', async () => {
    mocks.query.mockResolvedValue({ rows: [] });
    // The cancel lands after the first safe point, while A is being proposed.
    let checks = 0;
    const cancel = { signal: new AbortController().signal, requested: () => checks++ > 0 };
    const proposeAction = vi.fn();
    const ctx = { ...stepCtx(Outcome.ALLOW, proposeAction), cancel };
    const pending = (requestId: string, awaitControl?: true) => ({
      ...{ toolUseId: requestId, modelName: 'secrets_request', input, requestId, awaitControl },
    });
    const run = resumePending(ctx, [
      pending(ULID_A),
      pending(ULID_B, true),
      pending(GUARD_REQUEST_ID),
    ]);
    await expect(run).rejects.toBeInstanceOf(CancelledFailure);
    expect(checks).toBeGreaterThan(1);
    expect(proposeAction).not.toHaveBeenCalled();
    const events = insertedEvents().map((e) => [e.type, e.payload.status, e.payload.requestId]);
    expect(events).toEqual([
      [EVENT_TYPES.toolOutcome, 'cancelled', ULID_A],
      [EVENT_TYPES.toolOutcome, 'cancelled', GUARD_REQUEST_ID],
    ]);
  });
});
