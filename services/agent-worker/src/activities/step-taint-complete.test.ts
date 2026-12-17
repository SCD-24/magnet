import { describe, expect, it } from 'vitest';
import { base, harness, textRes } from './step-harness.js';

const input = base;
/** The params of the history insert: the user row's, then the agent row's flag at 12. */
function turnParams(h: ReturnType<typeof harness>): unknown[] {
  return (
    h.queries.find((x) => x.sql.includes('INSERT INTO history.interaction_turn'))?.params ?? []
  );
}
const AGENT_TAINT = 10;
const TAINT_COMPLETE = 12;

describe('turn rows record whether their taint is complete (taint_complete)', () => {
  it.each([
    ['off', false],
    ['shadow', false],
    ['enforce', true],
  ])('a Guard in %s stores taint_complete %s on the reply', async (mode, complete) => {
    const h = harness([textRes('done')], [], undefined, { gateMode: () => Promise.resolve(mode) });
    await h.acts.runAgentStep(input);
    expect(turnParams(h)[TAINT_COMPLETE]).toBe(complete);
  });

  it.each([
    ['an error', () => Promise.reject(new Error('unreachable'))],
    ['an unknown mode', () => Promise.resolve('bogus')],
  ])(
    'a mode the worker cannot read from the Guard (%s) counts as enforce',
    async (_n, gateMode) => {
      const h = harness([textRes('done')], [], undefined, { gateMode });
      await h.acts.runAgentStep(input);
      expect(turnParams(h)[TAINT_COMPLETE]).toBe(true);
    },
  );

  it('a worker without a Guard counts as enforce', async () => {
    const h = harness([textRes('done')], [], undefined, { guardClientFor: undefined });
    await h.acts.runAgentStep(input);
    expect(turnParams(h)[TAINT_COMPLETE]).toBe(true);
  });

  it('stores the flag even when the labels are empty, so {} is told from never-labelled', async () => {
    const h = harness([textRes('done')], [], undefined, { gateMode: () => Promise.resolve('off') });
    await h.acts.runAgentStep(input);
    expect(turnParams(h)[AGENT_TAINT]).toEqual([]);
    expect(turnParams(h)[TAINT_COMPLETE]).toBe(false);
  });
});
