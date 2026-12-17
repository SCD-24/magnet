import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { fakePool as sharedFakePool } from '@magnet/db/testing';
import { describe, expect, it, vi } from 'vitest';
import { NO_REPLY_SENTINEL } from './prompt-context.js';
import { allow, base, harness, textRes, useRes } from './step-harness.js';

/** A human message's step: its waking turn inherits no labels, so those are known complete. */
const human: RunAgentStepInput = { ...base, taintComplete: true };
/** The params of the history insert: the user row's flag at 12, then the agent row's at 13. */
function turnParams(h: ReturnType<typeof harness>): unknown[] {
  return (
    h.queries.find((x) => x.sql.includes('INSERT INTO history.interaction_turn'))?.params ?? []
  );
}
const AGENT_TAINT = 10;
const USER_COMPLETE = 12;
const AGENT_COMPLETE = 13;
const enforce = { gateMode: () => Promise.resolve('enforce') };
const turn = (extra: object = {}) => ({ role: 'agent', text: 'old', createdAt: 't', ...extra });
const withTurns = (turns: object[], over: object = {}): RunAgentStepInput => ({
  ...human,
  ...over,
  context: { ...base.context, turns: turns as RunAgentStepInput['context']['turns'] },
});

async function flags(input: RunAgentStepInput, extra: object = enforce) {
  const h = harness([textRes('done')], [], undefined, extra);
  await h.acts.runAgentStep(input);
  return { user: turnParams(h)[USER_COMPLETE], agent: turnParams(h)[AGENT_COMPLETE] };
}

describe('turn rows record whether their taint is complete (taint_complete)', () => {
  it.each([
    ['off', false],
    ['shadow', false],
    ['enforce', true],
  ])(
    'a Guard in %s stores taint_complete %s on the reply of a human message',
    async (mode, want) => {
      const out = await flags(human, { gateMode: () => Promise.resolve(mode) });
      expect(out.agent).toBe(want);
    },
  );

  it.each([
    ['an error', () => Promise.reject(new Error('unreachable'))],
    ['an unknown mode', () => Promise.resolve('bogus')],
  ])(
    'a mode the worker cannot read from the Guard (%s) counts as enforce',
    async (_n, gateMode) => {
      expect((await flags(human, { gateMode })).agent).toBe(true);
    },
  );

  it('a worker without a Guard counts as enforce', async () => {
    expect((await flags(human, { guardClientFor: undefined })).agent).toBe(true);
  });

  it('stores the flag even when the labels are empty, so {} is told from never-labelled', async () => {
    const h = harness([textRes('done')], [], undefined, { gateMode: () => Promise.resolve('off') });
    await h.acts.runAgentStep(human);
    expect(turnParams(h)[AGENT_TAINT]).toEqual([]);
    expect(turnParams(h)[AGENT_COMPLETE]).toBe(false);
  });
});

describe('taint_complete is true only when every input was complete', () => {
  it('a human message in enforce stores true on the user row and the reply', async () => {
    expect(await flags(human)).toEqual({ user: true, agent: true });
  });

  it('a wake that does not say its labels are complete stores false on both rows, in enforce', async () => {
    expect(await flags(base)).toEqual({ user: false, agent: false });
  });

  it('a read turn with no taint_complete (legacy or unknown) makes the reply false, in enforce', async () => {
    const out = await flags(withTurns([turn({ taint: [] })]));
    expect(out).toEqual({ user: true, agent: false });
  });

  it('a read turn stored incomplete makes the reply false, in enforce', async () => {
    expect((await flags(withTurns([turn({ taintComplete: false })]))).agent).toBe(false);
  });

  it('one incomplete turn among complete ones makes the reply false', async () => {
    const turns = [turn({ taintComplete: true }), turn({ taintComplete: true }), turn()];
    expect((await flags(withTurns(turns))).agent).toBe(false);
  });

  it('read turns that are all complete keep the reply true', async () => {
    const turns = [turn({ taintComplete: true }), turn({ taintComplete: true })];
    expect(await flags(withTurns(turns))).toEqual({ user: true, agent: true });
  });

  it('the user row never takes the round flag: inherited labels of an unknown wake stay false', async () => {
    const out = await flags({ ...base, taint: [] });
    expect(out.user).toBe(false);
  });

  it('a silent room turn stores the waking turn flag on its user row', async () => {
    const db = sharedFakePool({
      handler: (sql) =>
        sql.includes('INSERT INTO history.interaction_turn') ? [{ role: 'user' }] : [],
    });
    const member = { handle: 'coord', title: 'Coordinator', description: 'Leads' };
    const room = { ...human, context: { ...base.context, roomMembers: [member] } };
    const h = harness([textRes(NO_REPLY_SENTINEL)], [], undefined, { ...enforce, pool: db.pool });
    expect((await h.acts.runAgentStep(room)).kind).toBe('silent');
    const insert = db.calls.find((q) => q.sql.includes('INSERT INTO history.interaction_turn'));
    expect(insert?.params.at(-1)).toBe(true);
    db.calls.length = 0;
    const wake = harness([textRes(NO_REPLY_SENTINEL)], [], undefined, {
      ...enforce,
      pool: db.pool,
    });
    await wake.acts.runAgentStep({ ...room, taintComplete: undefined });
    expect(
      db.calls.find((q) => q.sql.includes('INSERT INTO history.interaction_turn'))?.params.at(-1),
    ).toBe(false);
  });
});

describe('a resumed or continued step keeps the earlier rounds in the flag', () => {
  const resume = (over: object) => ({
    ...human,
    resume: { messages: [{ role: 'user' as const, blocks: [] }], pending: [], ...over },
  });

  it('a resume from a state that does not say it was complete stores false', async () => {
    expect((await flags(resume({}))).agent).toBe(false);
  });

  it('a resume from a state that was complete stays true, in enforce', async () => {
    expect((await flags(resume({ taintComplete: true }))).agent).toBe(true);
  });

  it('a resume from a state that was complete but is read in shadow stores false', async () => {
    const out = await flags(resume({ taintComplete: true }), {
      gateMode: () => Promise.resolve('shadow'),
    });
    expect(out.agent).toBe(false);
  });

  it('results the workflow added on resume have unknown labels and store false', async () => {
    const completed = [
      { type: 'tool_result' as const, toolUseId: 'x', content: 'r', isError: false },
    ];
    expect((await flags(resume({ taintComplete: true, completed }))).agent).toBe(false);
  });

  it('a step whose first round ran under shadow replies false though the mode reads enforce later', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let mode = 'shadow';
      const gateMode = () => Promise.resolve(mode);
      const h = harness([textRes('unused')], [allow('ok')], undefined, {
        gateMode,
        model: {
          generate: () => {
            // The second model call comes after the mode cache (30 s) expired and the mode flipped.
            const first = calls++ === 0;
            if (!first) {
              mode = 'enforce';
              vi.setSystemTime(Date.now() + 31_000);
            }
            return Promise.resolve(first ? useRes('echo') : textRes('done'));
          },
        },
      });
      let calls = 0;
      await h.acts.runAgentStep(human);
      expect(turnParams(h)[AGENT_COMPLETE]).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
