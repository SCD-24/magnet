import { describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { memoryCheckpoint } from './checkpoint.js';
import type { GenerateResult } from './index.js';
import { allow, base, harness, textRes, useRes } from './step-harness.js';

const priced = (res: GenerateResult): GenerateResult => ({
  ...res,
  costUsdMicros: 100n,
  pricingKnown: true,
});
const unavailable = () => new ConnectError('gateway down', Code.Unavailable);

function setup(responses: Parameters<typeof harness>[0], input: RunAgentStepInput = base) {
  const details = { value: undefined as unknown };
  const h = harness(responses, [allow('ok')], undefined, {
    checkpoint: (key) => memoryCheckpoint(key, { details }),
  });
  return { ...h, details, input };
}

function recorded(h: ReturnType<typeof harness>): Record<string, unknown>[] {
  return h.queries
    .filter((q) => q.sql.includes('INSERT INTO event_log.event'))
    .flatMap((q) => {
      // A failed attempt inserts the payload at 4, the committed reply at 7.
      const at = q.params[3] === 'step.model_call' ? 4 : 7;
      return [JSON.parse(q.params[at] as string) as Record<string, unknown>];
    });
}

describe('runAgentStep round checkpoints', () => {
  it('resumes after the checkpointed rounds with exactly one more gateway call', async () => {
    const h = setup([
      priced(useRes('echo')),
      priced(useRes('echo')),
      unavailable(),
      priced(textRes('done')),
    ]);
    await expect(h.acts.runAgentStep(base)).rejects.toMatchObject({ nonRetryable: false });
    expect(h.requests).toHaveLength(3);
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
    expect(h.requests).toHaveLength(4);
    // The retried call sees the whole conversation of the two checkpointed rounds.
    expect(h.requests[3]?.messages).toEqual(h.requests[2]?.messages);
  });

  it('does not propose an action of a checkpointed round again', async () => {
    const h = setup([useRes('echo'), useRes('echo'), unavailable(), textRes('done')]);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    expect(h.proposed).toHaveLength(2);
    await h.acts.runAgentStep(base);
    expect(h.proposed).toHaveLength(2);
  });

  it('records the spend of the calls made once, by the attempt that ends the step', async () => {
    const h = setup([
      priced(useRes('echo')),
      priced(useRes('echo')),
      unavailable(),
      priced(textRes('done')),
    ]);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    expect(recorded(h)).toHaveLength(0);
    await h.acts.runAgentStep(base);
    const events = recorded(h);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ inputTokens: 3, outputTokens: 6, costUsdMicros: 300 });
  });

  it('ignores a checkpoint left by another step', async () => {
    const h = setup([useRes('echo'), unavailable(), useRes('echo'), textRes('done')]);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    const other = { ...base, taskId: '01ARZ3NDEKTSV4RRFFQ69G5FAW' };
    await h.acts.runAgentStep(other);
    // The other step started over: it asked for its own first round.
    expect(h.requests).toHaveLength(4);
    expect(h.proposed).toHaveLength(2);
  });

  it('runs without a checkpoint outside an activity', async () => {
    const h = harness([unavailable(), textRes('done')], [allow('ok')]);
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
  });
});
