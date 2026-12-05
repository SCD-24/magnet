import { CancelledFailure } from '@temporalio/activity';
import { describe, expect, it } from 'vitest';
import { CUT_OFF_NOTICE } from './final-reply.js';
import type { Response } from './step-harness.js';
import { allow, base, cancelSwitch, harness, textRes, useRes } from './step-harness.js';
import {
  ASKED_WRAP_UP_INSTRUCTION,
  TOO_MANY_ROUNDS_TEXT,
  WRAP_UP_INSTRUCTION,
} from './step-wrapup.js';

/** The cap these tests set; steps have none unless AGENT_MAX_TOOL_ROUNDS sets one. */
const MAX_TOOL_ROUNDS = 40;

const capped = (wrapUp: Response) =>
  harness(
    [...Array.from({ length: MAX_TOOL_ROUNDS }, () => useRes('echo')), wrapUp],
    [allow('ok')],
    undefined,
    { maxToolRounds: MAX_TOOL_ROUNDS },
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

  it('asks for a handover: what was done, what was not and why, and the exact next step', () => {
    expect(WRAP_UP_INSTRUCTION).toMatch(/^\[platform\] You have no tool calls left/);
    expect(WRAP_UP_INSTRUCTION).toContain('(1) what you did and found');
    expect(WRAP_UP_INSTRUCTION).toContain('(2) what you did not do and why');
    expect(WRAP_UP_INSTRUCTION).toContain('(3) the exact next step');
  });

  it('asks for a DONE, PARTIAL or BLOCKED status label before the three parts (#1428)', () => {
    for (const text of [WRAP_UP_INSTRUCTION, ASKED_WRAP_UP_INSTRUCTION]) {
      expect(text).toContain('starts with a status label, DONE');
      expect(text).toContain('PARTIAL or BLOCKED');
      expect(text.indexOf('BLOCKED')).toBeLessThan(text.indexOf('(1) what you did and found'));
    }
  });

  it('flags the step.model_call of a step that ended at the cap, and only that one', async () => {
    const capPayload = (h: ReturnType<typeof harness>) => {
      const insert = h.queries.find((q) => q.params.includes('step.model_call'));
      return JSON.parse(insert?.params[7] as string) as Record<string, unknown>;
    };
    const h = harness(
      [useRes('echo'), useRes('echo'), useRes('echo'), useRes('echo'), textRes('x')],
      [allow('ok')],
      undefined,
      { maxToolRounds: 4 },
    );
    await h.acts.runAgentStep(base);
    expect(h.requests).toHaveLength(5);
    expect(capPayload(h)).toMatchObject({ endedAtToolCap: true });
    const done = harness([useRes('echo'), textRes('x')], [allow('ok')]);
    await done.acts.runAgentStep(base);
    expect(capPayload(done)).not.toHaveProperty('endedAtToolCap');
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

  it('ends as the cancellation, with no stock reply, when the step is cancelled during the wrap-up', async () => {
    const c = cancelSwitch();
    const answers = [useRes('echo')];
    const generate = () => {
      const next = answers.shift();
      if (next !== undefined) return Promise.resolve(next);
      c.cancel();
      return Promise.reject(new Error('aborted'));
    };
    const extra = { ...c.deps, maxToolRounds: 1, model: { generate } };
    const h = harness([], [allow('ok')], undefined, extra);
    await expect(h.acts.runAgentStep(base)).rejects.toBeInstanceOf(CancelledFailure);
    expect(replyOf(h)).toBeUndefined();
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
