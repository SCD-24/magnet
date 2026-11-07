import { create, type MessageInitShape } from '@bufbuild/protobuf';
import {
  ActionOutcomeSchema,
  AfterErrorResponseSchema,
  Outcome,
  type AfterErrorRequest,
} from '@magnet/guard-proto';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import type { BrainClient } from '../brain/client.js';
import { AFTER_ERROR_DEADLINE_MS, errorClassOf } from '../brain/lookup.js';
import type { GuardClient } from '../guard/client.js';
import { computerTool } from './step-computer-harness.js';
import { errorClassOf as toolOutcomeClassOf } from './tool-outcome.js';
import { runToolUses, TOOL_UNAVAILABLE_TEXT } from './tools.js';
import type { ToolContext, ToolResultBlock, ToolUseBlock } from './tools.js';

const use = {
  type: 'tool_use',
  id: 'u1',
  name: 'computer_click',
  input: { b: 1, a: 2 },
} as ToolUseBlock;
const FAILED = 'computer_not_configured';

type Answer = (req: AfterErrorRequest) => Promise<ReturnType<typeof reply>>;

function reply(blockText: string, servedIds: string[] = []) {
  return create(AfterErrorResponseSchema, { blockText, servedIds });
}

function fakeBrain(answer: Answer) {
  const requests: AfterErrorRequest[] = [];
  const client = {
    afterError: (req: AfterErrorRequest) => {
      requests.push(req);
      return answer(req);
    },
  } as unknown as BrainClient;
  return { client, requests };
}

/** A context whose computer action is ALLOWed by the Guard but has no runtime: it fails as FAILED. */
function setup(outcome: MessageInitShape<typeof ActionOutcomeSchema>) {
  const guard = {
    proposeAction: () =>
      Promise.resolve(create(ActionOutcomeSchema, { ...{ outcome: Outcome.ALLOW }, ...outcome })),
  } as unknown as GuardClient;
  const warn = vi.fn();
  const ctx: ToolContext = {
    ...{ taskId: 't1', userId: 'u1', agentId: 'a1', definitionVersion: 'v1' },
    tools: [computerTool],
    guardFor: () => guard,
    newRequestId: () => 'req1',
    pool: fakePool().pool,
    gateEnforced: () => Promise.resolve(false),
    taint: ['web'],
    logger: { warn },
  };
  return { ctx, warn };
}

const content = async (ctx: ToolContext) => (await runToolUses(ctx, [use])).results[0]?.content;

afterEach(() => {
  vi.useRealTimers();
});

describe('after-error lookup in runToolUses', () => {
  it('appends the block text to the failing result and sends the request fields', async () => {
    const { ctx } = setup({});
    const brain = fakeBrain(() => Promise.resolve(reply('Tip: configure it.', ['b1'])));
    ctx.brainClient = brain.client;
    expect(await content(ctx)).toBe(`${FAILED}\n\nTip: configure it.`);
    const req = brain.requests[0];
    expect(req).toMatchObject({ userId: 'u1', agentId: 'a1', taskId: 't1', askLifted: false });
    expect(req).toMatchObject({ toolRef: 'computer@1:click', taskTaint: ['web'] });
    expect(req).toMatchObject({ errorClass: 'error:computer_not_configured' });
    expect(req?.callShape).toMatchObject({ tool: 'computer@1:click', names: ['a', 'b'] });
  });

  it('sends the tool-outcome class of a failing result the Guard rule does not class', async () => {
    const { ctx } = setup({});
    const brain = fakeBrain(() => Promise.resolve(reply('Tip')));
    ctx.brainClient = brain.client;
    const failing: ToolResultBlock = {
      type: 'tool_result',
      toolUseId: 'u1',
      content: FAILED,
      isError: true,
    };
    await content(ctx);
    expect(brain.requests[0]?.errorClass).toBe(toolOutcomeClassOf(failing));
  });

  it('sends the ids already served and grows them with each answer', async () => {
    const { ctx } = setup({});
    let n = 0;
    const brain = fakeBrain(() => Promise.resolve(reply('t', [`s${String((n += 1))}`])));
    ctx.brainClient = brain.client;
    await runToolUses(ctx, [use, use]);
    expect(brain.requests.map((r) => r.alreadyServedIds)).toEqual([[], ['s1']]);
    expect(ctx.servedIds).toEqual(['s1', 's2']);
  });

  it('returns the result unchanged and warns when the client is slower than the deadline', async () => {
    vi.useFakeTimers();
    const { ctx, warn } = setup({});
    let signal: AbortSignal | undefined;
    const slow = {
      afterError: (_: unknown, o: { signal: AbortSignal }) => {
        signal = o.signal;
        return new Promise(() => undefined);
      },
    } as unknown as BrainClient;
    ctx.brainClient = slow;
    const run = content(ctx);
    await vi.advanceTimersByTimeAsync(AFTER_ERROR_DEADLINE_MS);
    expect(await run).toBe(FAILED);
    expect(signal?.aborted).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.anything(), 'brain.after_error_failed');
  });

  it('returns the result unchanged and warns when the client throws', async () => {
    const { ctx, warn } = setup({});
    ctx.brainClient = fakeBrain(() => Promise.reject(new Error('down'))).client;
    expect(await content(ctx)).toBe(FAILED);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('returns the result unchanged without a client', async () => {
    const { ctx } = setup({});
    expect(await content(ctx)).toBe(FAILED);
  });

  it('never calls the client for a BLOCK, an unavailable ASK or a tool-unavailable result', async () => {
    const brain = fakeBrain(() => Promise.resolve(reply('x')));
    const block = setup({ outcome: Outcome.BLOCK, reason: 'no' });
    const ask = setup({ outcome: Outcome.ASK, approvalId: '' });
    const gone = setup({});
    const svid = ApplicationFailure.nonRetryable('x', WORKER_FAILURE_TYPES.missingAgentSvid);
    gone.ctx.guardFor = () => {
      throw svid;
    };
    for (const { ctx } of [block, ask, gone]) ctx.brainClient = brain.client;
    expect(await content(block.ctx)).toBe('action not permitted (BLOCK): no');
    expect(await content(ask.ctx)).toBe('approval unavailable');
    expect(await content(gone.ctx)).toBe(TOOL_UNAVAILABLE_TEXT);
    expect(brain.requests).toHaveLength(0);
  });
});

describe('errorClassOf parity with the Guard rule (record.rs result_error_class)', () => {
  const failed = (c: string): ToolResultBlock => ({
    type: 'tool_result',
    toolUseId: 'u',
    content: c,
    isError: true,
  });

  it.each([
    ['{"status":404}', 'http:4xx'],
    ['{"status":503,"error":"x"}', 'http:5xx'],
    ['{"status":700}', 'http:other'],
    ['{"error":"Rate_Limited"}', 'error:Rate_Limited'],
    ['{"error":"has space"}', 'error'],
    [`{"error":"${'a'.repeat(33)}"}`, 'error'],
    ['{"status":200,"error":"oops"}', 'error:oops'],
    ['plain Failure: text', 'error:plain'],
    ['{"status":"500"}', 'error:status500'],
  ])('%s -> %s', (body, cls) => {
    expect(errorClassOf(failed(body))).toBe(cls);
  });

  it('is ok for a successful result', () => {
    expect(errorClassOf({ ...failed('x'), isError: false })).toBe('ok');
  });
});
