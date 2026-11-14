import { describe, expect, it } from 'vitest';
import { Outcome } from '@magnet/guard-proto';
import type {
  AgentTool,
  RunAgentStepInput,
  StepResult,
  StepState,
  StepUsage,
} from '@magnet/runtime-contracts';
import { stepStateSchema } from '@magnet/runtime-contracts';
import type { GenerateResult } from './index.js';
import { allow, ask, base, harness, textRes, tool, useRes } from './step-harness.js';

const msgTool: AgentTool = {
  ...tool,
  modelName: 'send_agent_message',
  toolRef: 'magnet.send_agent_message',
  toolId: 'magnet',
  version: 0,
  action: 'send_agent_message',
};
const withMsg: RunAgentStepInput = { ...base, tools: [tool, msgTool] };
const msgRes = (extra: Partial<GenerateResult> = {}): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks: [
    {
      block: {
        case: 'toolUse',
        value: {
          id: 'm1',
          name: 'send_agent_message',
          inputJson: JSON.stringify({ recipient: '@r', text: 'hi' }),
        },
      },
    },
  ],
  ...extra,
});
const held = { outcome: Outcome.BLOCK, reason: 'control_held_by_user' };
const priced = (micros: bigint, known = true) => ({ costUsdMicros: micros, pricingKnown: known });

function suspended(res: StepResult): StepState {
  if (res.kind === 'replied' || res.kind === 'silent') throw new Error('expected a suspended step');
  return res.state;
}

/** The step.model_call payload persisted by a harness run. */
function modelCall(h: ReturnType<typeof harness>): Record<string, unknown> {
  const ev = h.queries.find(
    (q) => q.sql.includes('INSERT INTO event_log.event') && q.params[3] !== 'tool.started',
  );
  return JSON.parse(ev?.params[7] as string) as Record<string, unknown>;
}

describe('runAgentStep usage across suspension', () => {
  it('attaches the usage of the rounds before an approval suspension', async () => {
    const h = harness([{ ...useRes('echo'), ...priced(300n), provider: 'p' }], [ask('ap1')]);
    const state = suspended(await h.acts.runAgentStep(base));
    expect(state.usage).toEqual({
      model: 'm',
      provider: 'p',
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsdMicros: 300,
      pricingKnown: true,
      calls: 1,
      byModel: [
        {
          provider: 'p',
          model: 'm',
          calls: 1,
          inputTokens: 1,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsdMicros: 300,
          pricingKnown: true,
        },
      ],
      callLog: [
        expect.objectContaining({
          round: 0,
          provider: 'p',
          model: 'm',
          inputTokens: 1,
          outputTokens: 2,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsdMicros: 300,
          pricingKnown: true,
          stopReason: 'tool_use',
        }),
      ],
    });
    expect(stepStateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it('counts calls per (provider, model) across a failover and a suspension', async () => {
    const a = { model: 'ma', provider: 'pa' };
    const b = { model: 'mb', provider: 'pb', fallbackFrom: 'pa:ma' };
    const h1 = harness(
      [
        { ...useRes('echo'), ...a, ...priced(10n) },
        { ...useRes('echo'), ...a, ...priced(20n) },
      ],
      [allow('ok'), ask('ap1')],
    );
    const state = suspended(await h1.acts.runAgentStep(base));
    expect(state.usage?.calls).toBe(2);
    expect(state.usage?.byModel).toEqual([
      expect.objectContaining({ provider: 'pa', model: 'ma', calls: 2, costUsdMicros: 30 }),
    ]);
    const h2 = harness([{ ...textRes('x'), ...b, ...priced(5n) }], [allow('ok')]);
    await h2.acts.runAgentStep({ ...base, resume: state });
    const payload = modelCall(h2);
    expect(payload).toMatchObject({ calls: 3, inputTokens: 3, outputTokens: 6 });
    expect(payload.byModel).toEqual([
      {
        provider: 'pa',
        model: 'ma',
        calls: 2,
        inputTokens: 2,
        outputTokens: 4,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsdMicros: 30,
        pricingKnown: true,
      },
      {
        provider: 'pb',
        model: 'mb',
        calls: 1,
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsdMicros: 5,
        pricingKnown: true,
      },
    ]);
  });

  it('ANDs pricingKnown per entry and leaves cost off an entry that never reported', async () => {
    const h1 = harness(
      [
        { ...useRes('echo'), model: 'ma', provider: 'pa', ...priced(10n) },
        { ...useRes('echo'), model: 'ma', provider: 'pa', ...priced(0n, false) },
        { ...useRes('echo'), model: 'mb', provider: 'pb' },
      ],
      [allow('ok'), allow('ok'), ask('ap1')],
    );
    const state = suspended(await h1.acts.runAgentStep(base));
    const [first, second] = state.usage?.byModel ?? [];
    expect(first).toMatchObject({
      provider: 'pa',
      calls: 2,
      costUsdMicros: 10,
      pricingKnown: false,
    });
    expect(second).toMatchObject({ provider: 'pb', calls: 1 });
    expect(second).not.toHaveProperty('costUsdMicros');
    expect(second).not.toHaveProperty('pricingKnown');
    expect(stepStateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it('folds a legacy usage snapshot without byModel in as one entry', async () => {
    const h1 = harness([{ ...useRes('echo'), model: 'm', provider: 'p' }], [ask('ap1')]);
    const state = suspended(await h1.acts.runAgentStep(base));
    const { calls, byModel, ...legacy } = state.usage as StepUsage;
    expect(calls).toBe(1);
    expect(byModel).toHaveLength(1);
    const h2 = harness([{ ...textRes('x'), model: 'm', provider: 'p' }], [allow('ok')]);
    await h2.acts.runAgentStep({ ...base, resume: { ...state, usage: legacy } });
    const payload = modelCall(h2);
    expect(payload).toMatchObject({ calls: 2 });
    expect(payload.byModel).toEqual([
      expect.objectContaining({ provider: 'p', model: 'm', calls: 2, inputTokens: 2 }),
    ]);
  });

  it('records pre-suspension and post-resume rounds in the one step.model_call', async () => {
    const h1 = harness([{ ...useRes('echo'), ...priced(300n) }], [ask('ap1')]);
    const state = suspended(await h1.acts.runAgentStep(base));
    const h2 = harness([{ ...textRes('final'), ...priced(200n) }], [allow('ok')]);
    const res = await h2.acts.runAgentStep({ ...base, resume: state });
    expect(res.kind).toBe('replied');
    expect(modelCall(h2)).toMatchObject({
      inputTokens: 2,
      outputTokens: 4,
      costUsdMicros: 500,
      pricingKnown: true,
    });
  });

  it('carries usage out of an agent_messages suspension and back in', async () => {
    const h1 = harness([{ ...msgRes(), ...priced(70n) }], []);
    const res = await h1.acts.runAgentStep(withMsg);
    expect(res.kind).toBe('agent_messages');
    const state = suspended(res);
    expect(state.usage).toMatchObject({ inputTokens: 1, outputTokens: 2, costUsdMicros: 70 });
    const h2 = harness([{ ...textRes('done'), ...priced(30n) }], []);
    await h2.acts.runAgentStep({ ...withMsg, resume: state });
    expect(modelCall(h2)).toMatchObject({ inputTokens: 2, outputTokens: 4, costUsdMicros: 100 });
  });

  it('carries usage out of an awaiting_control suspension and back in', async () => {
    const h1 = harness([{ ...useRes('echo'), ...priced(11n) }], [held]);
    const res = await h1.acts.runAgentStep(base);
    expect(res.kind).toBe('awaiting_control');
    const state = suspended(res);
    expect(state.usage).toMatchObject({ inputTokens: 1, costUsdMicros: 11 });
    const h2 = harness([{ ...textRes('ok'), ...priced(9n) }], [allow('done')]);
    await h2.acts.runAgentStep({ ...base, resume: state });
    expect(modelCall(h2)).toMatchObject({ inputTokens: 2, costUsdMicros: 20 });
  });

  it('spends no extra model round on a control suspension or the resume that answers it', async () => {
    const plain = harness([useRes('echo'), textRes('done')], [allow('ok')]);
    await plain.acts.runAgentStep(base);
    const h1 = harness([useRes('echo')], [held]);
    const state = suspended(await h1.acts.runAgentStep(base));
    const h2 = harness([textRes('done')], []);
    await h2.acts.runAgentStep({ ...base, resume: state });
    expect(h1.requests.length + h2.requests.length).toBe(plain.requests.length);
    expect(h2.proposed).toHaveLength(0);
  });

  it('accumulates over several suspensions', async () => {
    let state = suspended(
      await harness([{ ...useRes('echo'), ...priced(1n) }], [ask('a1')]).acts.runAgentStep(base),
    );
    state = suspended(
      await harness([{ ...useRes('echo'), ...priced(2n) }], [ask('a2')]).acts.runAgentStep({
        ...base,
        resume: state,
      }),
    );
    expect(state.usage).toMatchObject({ inputTokens: 2, outputTokens: 4, costUsdMicros: 3 });
    const h = harness([{ ...textRes('fin'), ...priced(4n) }], [allow('ok')]);
    await h.acts.runAgentStep({ ...base, resume: state });
    expect(modelCall(h)).toMatchObject({ inputTokens: 3, outputTokens: 6, costUsdMicros: 7 });
  });

  it('keeps pricingKnown false once a pre-suspension round was unpriced', async () => {
    const h1 = harness([{ ...useRes('echo'), ...priced(0n, false) }], [ask('ap1')]);
    const state = suspended(await h1.acts.runAgentStep(base));
    expect(state.usage).toMatchObject({ costUsdMicros: 0, pricingKnown: false });
    const h2 = harness([{ ...textRes('x'), ...priced(5n) }], [allow('ok')]);
    await h2.acts.runAgentStep({ ...base, resume: state });
    expect(modelCall(h2)).toMatchObject({ costUsdMicros: 5, pricingKnown: false });
  });

  it('leaves cost fields unset when no round reported pricing', async () => {
    const h1 = harness([useRes('echo')], [ask('ap1')]);
    const state = suspended(await h1.acts.runAgentStep(base));
    expect(state.usage).not.toHaveProperty('costUsdMicros');
    expect(state.usage).not.toHaveProperty('pricingKnown');
    expect(state.usage).not.toHaveProperty('fallbackFrom');
    const h2 = harness([textRes('x')], [allow('ok')]);
    await h2.acts.runAgentStep({ ...base, resume: state });
    const payload = modelCall(h2);
    expect(payload).toMatchObject({ inputTokens: 2, outputTokens: 4 });
    expect(payload).not.toHaveProperty('costUsdMicros');
    expect(payload).not.toHaveProperty('pricingKnown');
  });

  it('keeps fallbackFrom sticky across the suspension', async () => {
    const h1 = harness([{ ...useRes('echo'), fallbackFrom: 'a:big' }], [ask('ap1')]);
    const state = suspended(await h1.acts.runAgentStep(base));
    expect(state.usage?.fallbackFrom).toBe('a:big');
    const h2 = harness([textRes('x')], [allow('ok')]);
    await h2.acts.runAgentStep({ ...base, resume: state });
    expect(modelCall(h2)).toMatchObject({ fallbackFrom: 'a:big' });
  });

  it('takes the latest model and provider after resume', async () => {
    const h1 = harness([{ ...useRes('echo'), model: 'm1', provider: 'p1' }], [ask('ap1')]);
    const state = suspended(await h1.acts.runAgentStep(base));
    const h2 = harness([{ ...textRes('x'), model: 'm2', provider: 'p2' }], [allow('ok')]);
    await h2.acts.runAgentStep({ ...base, resume: state });
    expect(modelCall(h2)).toMatchObject({ model: 'm2', provider: 'p2' });
  });

  it('resumes an old state without usage as zero totals', async () => {
    const h1 = harness([useRes('echo')], [ask('ap1')]);
    const { usage, ...old } = suspended(await h1.acts.runAgentStep(base));
    expect(usage).toBeDefined();
    const h2 = harness([textRes('x')], [allow('ok')]);
    const res = await h2.acts.runAgentStep({ ...base, resume: old });
    expect(res.kind).toBe('replied');
    expect(modelCall(h2)).toMatchObject({ inputTokens: 1, outputTokens: 2 });
  });

  it('is idempotent: a rerun does not re-seed usage or re-record events', async () => {
    const h1 = harness([{ ...useRes('echo'), ...priced(300n) }], [ask('ap1')]);
    const state = suspended(await h1.acts.runAgentStep(base));
    const snapshot = structuredClone(state);
    // Both reruns share one fixed clock, so their call logs (and `at`) compare equal.
    const clock = { now: () => 0 };
    const h2 = harness([{ ...textRes('x'), ...priced(1n) }], [allow('ok')], undefined, clock);
    await h2.acts.runAgentStep({ ...base, resume: state });
    const h3 = harness([{ ...textRes('x'), ...priced(1n) }], [allow('ok')], undefined, clock);
    await h3.acts.runAgentStep({ ...base, resume: state });
    expect(modelCall(h3)).toEqual(modelCall(h2));
    expect(modelCall(h3)).toMatchObject({ costUsdMicros: 301 });
    expect(state).toEqual(snapshot);
    const usage: StepUsage | undefined = state.usage;
    expect(usage?.costUsdMicros).toBe(300);
  });
});
