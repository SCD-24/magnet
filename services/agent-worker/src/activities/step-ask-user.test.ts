import { describe, expect, it, vi } from 'vitest';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import {
  QUESTION_CHANNEL_NOT_AVAILABLE_TEXT,
  QUESTION_NOT_AVAILABLE_TEXT,
  type AskOutcome,
} from '../questions/ask.js';
import { ASK_ALONE_TEXT, QUESTION_ASKED_TEXT } from '../questions/tool.js';
import type { GenerateResult } from './index.js';
import { allow, ask, base, harness, textRes, tool } from './step-harness.js';

const asked = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<AskOutcome>>());
vi.mock('../questions/ask.js', async (original) => ({
  ...(await original<typeof import('../questions/ask.js')>()),
  askQuestion: asked,
}));

const EXPIRES = '2030-01-01T00:00:00.000Z';
const askTool: AgentTool = {
  ...tool,
  modelName: 'ask_user',
  toolRef: 'ask_user@1:ask',
  toolId: 'ask_user',
  action: 'ask',
  destination: 'internal:ask_user',
};
const withAsk: RunAgentStepInput = { ...base, tools: [tool, askTool] };
const INPUT = { question: 'Deploy?', options: [{ id: 'y', label: 'Yes' }] };
const use = (id: string, name: string, input: object) => ({
  block: { case: 'toolUse' as const, value: { id, name, inputJson: JSON.stringify(input) } },
});
const res = (...blocks: ReturnType<typeof use>[]): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks,
});
const askRes = () => res(use('a1', 'ask_user', INPUT));

function waiting(r: StepResult) {
  if (r.kind !== 'awaiting_question') throw new Error(`expected awaiting_question, got ${r.kind}`);
  return r;
}

function stored(questionId = 'q1'): AskOutcome {
  return { ok: true, result: { question_id: questionId, duplicate: false, expires_at: EXPIRES } };
}

describe('runAgentStep ask_user', () => {
  it('writes the question and suspends; the ask call is not in state.pending', async () => {
    asked.mockReset().mockResolvedValue(stored());
    const h = harness([askRes(), textRes('not reached')], [allow('')]);
    const r = waiting(await h.acts.runAgentStep(withAsk));
    expect(r).toMatchObject({ toolUseId: 'a1', questionId: 'q1', expiresAt: EXPIRES });
    expect(r.state.pending).toEqual([]);
    // The conversation ends with the assistant turn holding the ask: the workflow adds its result.
    expect(r.state.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(h.requests).toHaveLength(1);
    expect(h.proposed.map((p) => p.toolRef)).toEqual(['ask_user@1:ask']);
  });

  it('asks as the step: scope from trusted state, the question id is the Guard request id', async () => {
    asked.mockReset().mockResolvedValue(stored());
    const h = harness([askRes()], [allow('')]);
    await h.acts.runAgentStep(withAsk);
    const [, scope, input] = asked.mock.calls[0] as [unknown, Record<string, string>, unknown];
    expect(scope).toEqual({
      userId: base.userId,
      agentId: base.agentId,
      taskId: base.taskId,
      threadId: base.threadId,
      requestId: h.proposed[0]?.requestId,
    });
    expect(input).toEqual(INPUT);
  });

  it('records a tool.outcome for the ask without the answer', async () => {
    asked.mockReset().mockResolvedValue(stored());
    const h = harness([askRes()], [allow('')]);
    await h.acts.runAgentStep(withAsk);
    const events = h.queries.filter((q) => q.sql.includes('INSERT INTO event_log.event'));
    const payloads = events.map((q) => JSON.parse(String(q.params[4])) as Record<string, unknown>);
    expect(payloads.map((p) => [p['toolRef'], p['status']])).toEqual([
      ['ask_user@1:ask', undefined],
      ['ask_user@1:ask', 'ok'],
    ]);
    // Only the call's shape and the size of a fixed text; neither the question nor an answer.
    expect(JSON.stringify(payloads)).not.toContain('Deploy?');
    expect(payloads[1]?.['resultBytes']).toBe(new TextEncoder().encode(QUESTION_ASKED_TEXT).length);
  });

  it('resumes with the answer as the ask call result and does not ask again', async () => {
    asked.mockReset().mockResolvedValue(stored());
    const h1 = harness([askRes()], [allow('')]);
    const r = waiting(await h1.acts.runAgentStep(withAsk));
    const completed = [
      { type: 'tool_result' as const, toolUseId: 'a1', content: 'Yes', isError: false },
    ];
    const h2 = harness([textRes('done')], []);
    const out = await h2.acts.runAgentStep({ ...withAsk, resume: { ...r.state, completed } });
    expect(out.kind).toBe('replied');
    expect(asked).toHaveBeenCalledTimes(1);
    expect(h2.proposed).toHaveLength(0);
    const last = h2.requests[0]?.messages.at(-1);
    expect(last?.blocks?.[0]?.block.value).toMatchObject({ toolUseId: 'a1', content: 'Yes' });
  });

  it('answers a refused question with a tool error and the step goes on', async () => {
    asked.mockReset().mockResolvedValue({ ok: false, text: 'limit_reached: wait' });
    const h = harness([askRes(), textRes('done')], [allow('')]);
    expect((await h.acts.runAgentStep(withAsk)).kind).toBe('replied');
    const v = h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as {
      content: string;
      isError: boolean;
    };
    expect(v).toMatchObject({ content: 'limit_reached: wait', isError: true });
  });

  it('answers a replay with no readable expiry with a tool error, not a wait', async () => {
    asked
      .mockReset()
      .mockResolvedValue({ ok: true, result: { question_id: 'q1', duplicate: true } });
    const h = harness([askRes(), textRes('done')], [allow('')]);
    expect((await h.acts.runAgentStep(withAsk)).kind).toBe('replied');
  });

  it('refuses an ask of an unattended run in the worker even if the Guard allows it', async () => {
    asked.mockReset();
    const h = harness([askRes(), textRes('done')], [allow('')]);
    expect((await h.acts.runAgentStep({ ...withAsk, unattended: true })).kind).toBe('replied');
    expect(asked).not.toHaveBeenCalled();
    const v = h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as {
      content: string;
      isError: boolean;
    };
    expect(v).toMatchObject({ content: QUESTION_NOT_AVAILABLE_TEXT, isError: true });
  });

  it('refuses an ask of a channel turn in the worker even if the Guard allows it (#958 L1)', async () => {
    asked.mockReset();
    const h = harness([askRes(), textRes('done')], [allow('')]);
    const input = { ...withAsk, context: { ...withAsk.context, replySurface: 'channel' as const } };
    expect((await h.acts.runAgentStep(input)).kind).toBe('replied');
    expect(asked).not.toHaveBeenCalled();
    const v = h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as {
      content: string;
      isError: boolean;
    };
    expect(v).toMatchObject({ content: QUESTION_CHANNEL_NOT_AVAILABLE_TEXT, isError: true });
  });

  it.each([['web' as const], [undefined]])('still asks on a %s reply surface', async (surface) => {
    asked.mockReset().mockResolvedValue(stored());
    const context = {
      ...withAsk.context,
      ...(surface === undefined ? {} : { replySurface: surface }),
    };
    const h = harness([askRes(), textRes('not reached')], [allow('')]);
    waiting(await h.acts.runAgentStep({ ...withAsk, context }));
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('suspends with the first ask expiry on a replay', async () => {
    const first = '2029-06-01T00:00:00.000Z';
    asked.mockReset().mockResolvedValue({
      ok: true,
      result: { question_id: 'q1', duplicate: true, expires_at: first },
    });
    const h = harness([askRes()], [allow('')]);
    expect(waiting(await h.acts.runAgentStep(withAsk)).expiresAt).toBe(first);
  });

  it('refuses an ask that shares its round with another tool call, and runs the other', async () => {
    asked.mockReset();
    const h = harness(
      [res(use('e1', 'echo', { a: 1 }), use('a1', 'ask_user', INPUT)), textRes('done')],
      [allow('ok')],
    );
    expect((await h.acts.runAgentStep(withAsk)).kind).toBe('replied');
    expect(asked).not.toHaveBeenCalled();
    expect(h.proposed.map((p) => p.toolRef)).toEqual(['echo@1:run']);
    const blocks = h.requests[1]?.messages.at(-1)?.blocks ?? [];
    const refused = blocks.map((b) => b.block.value as { toolUseId: string; content: string });
    expect(refused.find((b) => b.toolUseId === 'a1')?.content).toBe(ASK_ALONE_TEXT);
    expect(refused.find((b) => b.toolUseId === 'e1')?.content).toContain('ok');
  });

  it('after an approval, suspends on the question with nothing pending; the ask is not re-asked', async () => {
    asked.mockReset().mockResolvedValue(stored());
    const h1 = harness([askRes()], [ask('ap1')]);
    const first = await h1.acts.runAgentStep(withAsk);
    if (first.kind !== 'awaiting_approval') throw new Error(`got ${first.kind}`);
    expect(asked).not.toHaveBeenCalled();
    const h2 = harness([textRes('not reached')], [allow('')]);
    const r = waiting(await h2.acts.runAgentStep({ ...withAsk, resume: first.state }));
    expect(r).toMatchObject({ toolUseId: 'a1', questionId: 'q1', expiresAt: EXPIRES });
    expect(r.state.pending).toEqual([]);
    expect(h2.requests).toHaveLength(0);
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
