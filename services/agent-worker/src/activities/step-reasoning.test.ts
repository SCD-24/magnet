import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { memoryCheckpoint, memoryResultStore } from './checkpoint.js';
import type { GenerateRequest, GenerateResult } from './index.js';
import { allow, ask, base, harness, textRes, useRes } from './step-harness.js';
import type { OutcomeInit, Response } from './step-harness.js';

/** A reply that opens with a reasoning block of `provider`, marked by its opaque state. */
const reasoned = (res: GenerateResult, provider: string, opaqueState: string): GenerateResult => ({
  ...res,
  provider,
  blocks: [
    { block: { case: 'reasoning', value: { provider, text: 'thinking', opaqueState } } },
    ...(res.blocks ?? []),
  ],
});
const carries = (req: GenerateRequest | undefined, mark: string) =>
  JSON.stringify(req?.messages ?? []).includes(mark);

/** A harness whose attempts share one checkpoint and result store, like a retried activity. */
function retried(responses: Response[], outcomes: (OutcomeInit | Error)[]) {
  const details = { value: undefined as unknown };
  const store = memoryResultStore();
  const h = harness(responses, outcomes, undefined, {
    resultStore: store,
    checkpoint: (key) => memoryCheckpoint(key, { details, store }),
  });
  return { ...h, details };
}

describe('runAgentStep reasoning blocks', () => {
  it('sends a round its reasoning back unchanged, first in its assistant message', async () => {
    const h = harness(
      [reasoned(useRes('echo'), 'anthropic', 'sig1'), textRes('done')],
      [allow('ok')],
    );
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    const assistant = h.requests[1]?.messages.find((m) => m.blocks?.[1]?.block.case === 'toolUse');
    expect(assistant?.blocks?.[0]).toEqual({
      block: {
        case: 'reasoning',
        value: { provider: 'anthropic', text: 'thinking', opaqueState: 'sig1' },
      },
    });
    // Nothing the step writes (turns, events) holds it.
    expect(JSON.stringify(h.queries)).not.toContain('sig1');
  });

  it('drops the reasoning once another provider serves the step', async () => {
    const other = { ...useRes('echo'), provider: 'openai' };
    const h = harness(
      [reasoned(useRes('echo'), 'anthropic', 'sig1'), other, textRes('done')],
      [allow('ok')],
    );
    await h.acts.runAgentStep(base);
    expect(carries(h.requests[1], 'sig1')).toBe(true);
    expect(carries(h.requests[2], 'sig1')).toBe(false);
  });

  it('leaves the reasoning of a checkpointed round out of a retry', async () => {
    const down = new ConnectError('gateway down', Code.Unavailable);
    const h = retried(
      [reasoned(useRes('echo'), 'anthropic', 'sig1'), down, textRes('done')],
      [allow('ok')],
    );
    await expect(h.acts.runAgentStep(base)).rejects.toBeDefined();
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    expect(carries(h.requests[1], 'sig1')).toBe(true);
    // The restored round reads back changed (images detached), so its reasoning is not kept.
    expect(carries(h.requests[2], 'sig1')).toBe(false);
    expect(JSON.stringify(h.details.value ?? null)).not.toContain('sig1');
  });

  it('leaves the reasoning of a frozen round intent out of a retry', async () => {
    const died = new Error('worker lost');
    const h = retried(
      [reasoned(useRes('echo'), 'anthropic', 'sig1'), textRes('done')],
      [died, allow('ok')],
    );
    await expect(h.acts.runAgentStep(base)).rejects.toThrow('worker lost');
    expect((await h.acts.runAgentStep(base)).kind).toBe('replied');
    expect(h.requests).toHaveLength(2);
    expect(carries(h.requests[1], 'sig1')).toBe(false);
  });

  it('leaves the reasoning out of a suspended step state', async () => {
    const h = harness([reasoned(useRes('echo'), 'anthropic', 'sig1')], [ask('ap1')]);
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('awaiting_approval');
    expect(JSON.stringify(res)).not.toContain('sig1');
  });
});
