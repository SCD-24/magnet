import { describe, expect, it } from 'vitest';
import { MAX_TOOL_ROUNDS } from './index.js';
import { CUT_OFF_NOTICE } from './final-reply.js';
import type { Response } from './step-harness.js';
import { allow, base, harness, textRes, useRes } from './step-harness.js';
import { TOO_MANY_ROUNDS_TEXT, WRAP_UP_INSTRUCTION } from './step-wrapup.js';

const capped = (wrapUp: Response) =>
  harness(
    [...Array.from({ length: MAX_TOOL_ROUNDS }, () => useRes('echo')), wrapUp],
    [allow('ok')],
  );

const replyOf = (h: ReturnType<typeof harness>) =>
  h.queries.find((q) => q.sql.includes('INSERT INTO history.interaction_turn'))?.params;

describe('runAgentStep wrap-up after the tool-round cap', () => {
  it('asks the model once more, with tools offered, and replies with its text', async () => {
    const h = capped(textRes('found X, could not finish Y'));
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
    expect(h.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
    expect(h.proposed).toHaveLength(MAX_TOOL_ROUNDS);
    expect(replyOf(h)).toContain('found X, could not finish Y');
    const last = h.requests[MAX_TOOL_ROUNDS];
    expect(last?.tools).toHaveLength(1);
    expect(last?.messages.at(-2)?.role).toBe(2);
    const final = last?.messages.at(-1);
    expect(final?.role).toBe(1);
    expect(final?.blocks?.[0]?.block.case).toBe('toolResult');
    expect(final?.blocks?.at(-1)?.block).toMatchObject({
      case: 'text',
      value: WRAP_UP_INSTRUCTION,
    });
  });

  it('falls back to the stock text when the wrap-up only asks for a tool', async () => {
    const h = capped(useRes('echo'));
    await h.acts.runAgentStep(base);
    expect(h.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);
    expect(h.proposed).toHaveLength(MAX_TOOL_ROUNDS);
    expect(replyOf(h)).toContain(TOO_MANY_ROUNDS_TEXT);
  });

  it('falls back to the stock text, without failing the step, when the wrap-up call throws', async () => {
    const h = capped(new Error('gateway down'));
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
    expect(replyOf(h)).toContain(TOO_MANY_ROUNDS_TEXT);
  });

  it('adds the cut-off notice when the wrap-up reply hit the output limit', async () => {
    const h = capped({ ...textRes('half an answ'), stopReason: 'max_tokens' });
    await h.acts.runAgentStep(base);
    expect(replyOf(h)).toContain(`half an answ\n\n${CUT_OFF_NOTICE}`);
  });

  it('uses the wrap-up text and does not run a tool it also asks for', async () => {
    const h = capped({ ...useRes('echo'), text: 'partial answer' });
    await h.acts.runAgentStep(base);
    expect(h.proposed).toHaveLength(MAX_TOOL_ROUNDS);
    expect(replyOf(h)).toContain('partial answer');
  });
});
