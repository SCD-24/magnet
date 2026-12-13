import { create } from '@bufbuild/protobuf';
import { ActionOutcomeSchema } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import { allow, base, harness, textRes, useRes } from './step-harness.js';
import { STEP_TIME_MARGIN_MS } from './step-suspend.js';

/** The step attempt's time limit in these tests: the margin is reached 1 s into the step. */
const LIMIT_MS = STEP_TIME_MARGIN_MS + 1000;

describe('runAgentStep near its time limit', () => {
  it('ends with continue after the tool round past the margin; a fresh step sees its results', async () => {
    let t = 0;
    // The tool round runs long: the clock passes the margin while the Guard allows the call.
    const guardClientFor = () => ({
      proposeAction: () => {
        t = 1000;
        return Promise.resolve(create(ActionOutcomeSchema, allow('tool-out')));
      },
      closeSecretWindows: () => Promise.resolve(0),
      getGateMode: () => Promise.resolve('off'),
    });
    const extra = { now: () => t, stepTimeLimitMs: LIMIT_MS, guardClientFor };
    const h1 = harness([useRes('echo'), textRes('not reached')], [], undefined, extra);
    const res = await h1.acts.runAgentStep(base);
    if (res.kind !== 'continue') throw new Error(`expected continue, got ${res.kind}`);
    expect(h1.requests).toHaveLength(1);
    expect(h1.queries.some((q) => q.sql.includes('INSERT INTO history.interaction_turn'))).toBe(
      false,
    );
    expect(res.state.pending).toEqual([]);
    expect(res.state.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(res.state.messages[2]?.blocks[0]).toMatchObject({
      type: 'tool_result',
      toolUseId: 'u0',
    });
    expect(res.state.usage).toMatchObject({ inputTokens: 1, outputTokens: 2 });
    const h2 = harness([textRes('done')], []);
    const out = await h2.acts.runAgentStep({ ...base, resume: res.state });
    expect(out.kind).toBe('replied');
    const v = h2.requests[0]?.messages.at(-1)?.blocks?.[0]?.block.value as {
      toolUseId: string;
      content: string;
    };
    expect(v.toolUseId).toBe('u0');
    expect(v.content).toContain('tool-out');
  });

  it('keeps going while the margin is not reached', async () => {
    const extra = { now: () => 0, stepTimeLimitMs: LIMIT_MS };
    const h = harness([useRes('echo'), textRes('done')], [allow('ok')], undefined, extra);
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    expect(h.requests).toHaveLength(2);
  });
});
