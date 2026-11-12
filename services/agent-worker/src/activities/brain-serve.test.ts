import { create, type MessageInitShape } from '@bufbuild/protobuf';
import {
  ActionOutcomeSchema,
  AfterErrorResponseSchema,
  BeforeCallResponseSchema,
  Outcome,
  type AfterErrorRequest,
  type BeforeCallRequest,
} from '@magnet/guard-proto';
import type { ModelMessage } from '@magnet/runtime-contracts';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakePool } from '@magnet/db/testing';
import type { BrainClient } from '../brain/client.js';
import { BEFORE_CALL_DEADLINE_MS } from '../brain/before-call.js';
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
/** ULID ids, so the tool.started and tool.outcome rows insert without a warn. */
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const USER = '01BX5ZZKBKACTAV9WEVGEMMVRZ';
const AGENT = '01HZ3NDEKTSV4RRFFQ69G5FAZ0';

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
  const proposeAction = vi.fn(() =>
    Promise.resolve(create(ActionOutcomeSchema, { ...{ outcome: Outcome.ALLOW }, ...outcome })),
  );
  const guard = { proposeAction } as unknown as GuardClient;
  const warn = vi.fn();
  const ctx: ToolContext = {
    ...{ taskId: TASK, userId: USER, agentId: AGENT, definitionVersion: 'v1', threadId: 'th1' },
    tools: [computerTool],
    guardFor: () => guard,
    newRequestId: () => 'req1',
    pool: fakePool().pool,
    gateEnforced: () => Promise.resolve(false),
    taint: ['web'],
    logger: { warn },
  };
  return { ctx, warn, proposeAction };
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
    expect(req).toMatchObject({ userId: USER, agentId: AGENT, taskId: TASK, askLifted: false });
    expect(req?.threadId).toBe('th1');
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
    expect(warn).toHaveBeenCalledWith(expect.anything(), 'brain.after_error_failed');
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

describe('before-call interception in runToolUses', () => {
  const KEY = 'computer@1:click\u001f\u001f\u001fa,b';
  const LESSON = '<brain_record>Use x.</brain_record>';

  function lessonBrain(answer: () => Promise<ReturnType<typeof lesson>>) {
    const requests: BeforeCallRequest[] = [];
    const beforeCall = (req: BeforeCallRequest) => {
      requests.push(req);
      return answer();
    };
    const client = { beforeCall, afterError: () => Promise.resolve(reply('')) };
    return { client: client as unknown as BrainClient, requests };
  }
  function lesson(blockText: string) {
    return create(BeforeCallResponseSchema, { blockText, servedIds: ['l1'] });
  }
  function strong(brain?: ReturnType<typeof lessonBrain>) {
    const s = setup({});
    s.ctx.strongKeys = new Set([KEY]);
    if (brain !== undefined) s.ctx.brainClient = brain.client;
    return s;
  }

  it('answers the first matching call with the lesson, unproposed; the repeat runs', async () => {
    const brain = lessonBrain(() => Promise.resolve(lesson(LESSON)));
    const { ctx, proposeAction } = strong(brain);
    const first = await runToolUses(ctx, [use]);
    expect(first.results).toEqual([
      { type: 'tool_result', toolUseId: 'u1', content: LESSON, isError: false },
    ]);
    expect(proposeAction).not.toHaveBeenCalled();
    expect(ctx.taint).toEqual(['web']);
    expect(brain.requests[0]).toMatchObject({ userId: USER, agentId: AGENT, taskId: TASK });
    expect(brain.requests[0]).toMatchObject({ threadId: 'th1', toolRef: 'computer@1:click' });
    expect(ctx.servedIds).toEqual(['l1']);
    expect(await content(ctx)).toBe(FAILED);
    expect(proposeAction).toHaveBeenCalledOnce();
    expect(brain.requests).toHaveLength(1);
  });

  it('proposes normally without a client or when the key is not strong', async () => {
    const bare = strong();
    expect(await content(bare.ctx)).toBe(FAILED);
    const brain = lessonBrain(() => Promise.resolve(lesson(LESSON)));
    const other = strong(brain);
    other.ctx.strongKeys = new Set(['other']);
    expect(await content(other.ctx)).toBe(FAILED);
    expect(brain.requests).toHaveLength(0);
  });

  it('proposes normally when the client is slower than the deadline', async () => {
    vi.useFakeTimers();
    const { ctx, proposeAction, warn } = strong(lessonBrain(() => new Promise(() => undefined)));
    const run = content(ctx);
    await vi.advanceTimersByTimeAsync(BEFORE_CALL_DEADLINE_MS);
    expect(await run).toBe(FAILED);
    expect(proposeAction).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.anything(), 'brain.before_call_failed');
  });

  it('does not use BeforeCall once a skill was loaded in the step history', async () => {
    const brain = lessonBrain(() => Promise.resolve(lesson(LESSON)));
    const { ctx } = strong(brain);
    ctx.tools = [
      ...ctx.tools,
      { ...computerTool, modelName: 'skills_read', toolRef: 'skills@1:read' },
    ];
    const history: ModelMessage[] = [
      {
        role: 'assistant',
        blocks: [{ type: 'tool_use', id: 's1', name: 'skills_read', input: {} }],
      },
      {
        role: 'user',
        blocks: [{ type: 'tool_result', toolUseId: 's1', content: 'x', isError: false }],
      },
    ];
    expect((await runToolUses(ctx, [use], history)).results[0]?.content).toBe(FAILED);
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
