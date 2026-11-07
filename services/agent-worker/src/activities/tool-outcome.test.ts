import { EVENT_TYPES, toolOutcomePayloadSchema } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import { recordToolOutcome } from './tool-outcome.js';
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
