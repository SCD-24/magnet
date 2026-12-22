import { fakePool } from '@magnet/db/testing';
import { describe, expect, it } from 'vitest';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type { AgentTool, GateMode, RunAgentStepInput } from '@magnet/runtime-contracts';
import type { GenerateResult } from './index.js';
import { allow, base, decided, harness, textRes, tool } from './step-harness.js';

const webFetch: AgentTool = {
  ...tool,
  modelName: 'web__fetch',
  toolRef: 'web_fetch@1:fetch',
  toolId: 'web_fetch',
  action: 'fetch',
  destination: '',
  credentialHandle: '',
  destinationArg: 'url',
};
const reader: AgentTool = {
  ...tool,
  modelName: 'crm__lookup',
  toolRef: 'crm@1:lookup',
  toolId: 'crm',
  action: 'lookup',
  destination: 'https://crm.example/api',
  risk: 'read',
};

const MODES: GateMode[] = ['off', 'shadow', 'enforce'];
const human: RunAgentStepInput = { ...base, tools: [tool, webFetch, reader], taintComplete: true };

const USER_TAINT = 8;
const AGENT_TAINT = 10;
const USER_COMPLETE = 12;
const AGENT_COMPLETE = 13;
const DELIVERY_TAINT = 5;
const DELIVERY_COMPLETE = 7;

const use = (name: string, args: object): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks: [
    { block: { case: 'toolUse', value: { id: 'u0', name, inputJson: JSON.stringify(args) } } },
  ],
});

const withTurns = (turns: object[]): RunAgentStepInput => ({
  ...human,
  context: { ...base.context, turns: turns as RunAgentStepInput['context']['turns'] },
});
const withPins = (tainted: boolean[]): RunAgentStepInput => ({
  ...human,
  context: {
    ...base.context,
    pinned: tainted.map((t, i) => ({ title: `p${i}`, text: 'x', tainted: t })),
  },
});
const webTurn = (extra: object = {}) => ({
  role: 'agent',
  text: 'old',
  createdAt: 't',
  taint: ['web'],
  taintComplete: true,
  ...extra,
});

type H = ReturnType<typeof harness>;
const turnInsert = (h: H) =>
  h.queries.find((q) => q.sql.includes('INSERT INTO history.interaction_turn'));

async function stored(
  mode: GateMode,
  step: RunAgentStepInput,
  rounds: { responses: GenerateResult[]; outcomes?: Parameters<typeof harness>[1] } = {
    responses: [textRes('done')],
  },
) {
  const h = harness(rounds.responses, rounds.outcomes ?? [], undefined, {
    gateMode: () => Promise.resolve(mode),
  });
  await h.acts.runAgentStep(step);
  const params = turnInsert(h)?.params ?? [];
  const event = h.queries.find(
    (q) => q.sql.includes('INSERT INTO event_log.event') && q.params[9] === EVENT_TYPES.agentReply,
  );
  return {
    h,
    user: params[USER_TAINT],
    agent: params[AGENT_TAINT],
    userComplete: params[USER_COMPLETE],
    agentComplete: params[AGENT_COMPLETE],
    event: event === undefined ? undefined : (JSON.parse(event.params[10] as string) as object),
  };
}

describe('labels stored on the turns of a step, by gate mode', () => {
  it.each([
    ['off', false],
    ['shadow', false],
    ['enforce', true],
  ] as const)(
    'a context turn labelled web reaches the stored reply in every mode, complete only in enforce (%s)',
    async (mode, complete) => {
      const out = await stored(mode, withTurns([webTurn()]));
      expect(out).toMatchObject({
        ...{ user: [], agent: ['web'], userComplete: true, agentComplete: complete },
        event: { taint: ['web'] },
      });
    },
  );

  it.each([
    ['off', false],
    ['shadow', false],
    ['enforce', false],
  ] as const)(
    'a summary turn as memory-engine sends it (web, incomplete) stores web in every mode (%s)',
    async (mode, complete) => {
      const out = await stored(mode, withTurns([webTurn({ role: 'user', taintComplete: false })]));
      expect(out).toMatchObject({
        ...{ user: [], agent: ['web'], userComplete: true, agentComplete: complete },
        event: { taint: ['web'] },
      });
    },
  );

  it.each([
    ['off', false],
    ['shadow', false],
    ['enforce', true],
  ] as const)(
    'one tainted pin among clean ones reaches the stored reply in every mode (%s)',
    async (mode, complete) => {
      const out = await stored(mode, withPins([false, true]));
      expect(out).toMatchObject({
        ...{ user: [], agent: ['web'], userComplete: true, agentComplete: complete },
        event: { taint: ['web'] },
      });
    },
  );

  it.each(MODES)('clean pins store no label in %s', async (mode) => {
    const out = await stored(mode, withPins([false]));
    expect(out.agent).toEqual([]);
  });

  it.each([
    ['off', false],
    ['shadow', false],
    ['enforce', true],
  ] as const)(
    'a web_fetch result is stored on the reply in every mode (%s), complete only in enforce',
    async (mode, complete) => {
      const out = await stored(mode, human, {
        responses: [use('web__fetch', { url: 'https://a.example/p' }), textRes('done')],
        outcomes: [decided('page')],
      });
      expect(out).toMatchObject({ user: [], agent: ['web'], userComplete: true });
      expect(out.agentComplete).toBe(complete);
      expect(out.event).toMatchObject({ taint: ['web'] });
    },
  );

  it.each([
    ['off', [], false],
    ['shadow', [], false],
    ['enforce', ['web'], true],
  ] as const)(
    'a connector read result is stored on the reply only in enforce (%s)',
    async (mode, agent, complete) => {
      const out = await stored(mode, human, {
        responses: [use('crm__lookup', {}), textRes('done')],
        outcomes: [decided('row')],
      });
      expect(out).toMatchObject({ user: [], agent, userComplete: true, agentComplete: complete });
    },
  );

  it.each(MODES)('inherited taint is stored on both turns in %s', async (mode) => {
    const out = await stored(mode, { ...human, taint: ['web'] });
    expect(out).toMatchObject({ user: ['web'], agent: ['web'], userComplete: true });
    expect(out.event).toMatchObject({ taint: ['web'] });
  });

  it.each(MODES)(
    'a wake with inherited taint and no known completeness stores it, flagged false, in %s',
    async (mode) => {
      const out = await stored(mode, { ...human, taintComplete: undefined, taint: ['web'] });
      expect(out).toMatchObject({
        user: ['web'],
        agent: ['web'],
        userComplete: false,
        agentComplete: false,
      });
    },
  );

  it.each(MODES)('a clean step stores empty labels on both turns in %s', async (mode) => {
    const out = await stored(mode, human);
    expect(out).toMatchObject({ user: [], agent: [] });
    expect(out.event).not.toHaveProperty('taint');
  });

  it.each(MODES)('the user turn never takes labels read from the context in %s', async (mode) => {
    const out = await stored(mode, withTurns([webTurn()]));
    expect(out.user).toEqual([]);
  });

  it('a read turn that is unlabelled and incomplete adds no label in enforce, only the false flag', async () => {
    const out = await stored('enforce', withTurns([webTurn({ taint: [], taintComplete: false })]));
    expect(out).toMatchObject({ agent: [], agentComplete: false });
  });

  it.each(MODES)('a labelled turn and a tool result are both stored in %s', async (mode) => {
    const out = await stored(mode, withTurns([webTurn({ taint: ['mcp'] })]), {
      responses: [use('web__fetch', { url: 'https://a.example/p' }), textRes('done')],
      outcomes: [decided('page')],
    });
    expect(out.agent).toEqual(['web', 'mcp']);
  });
});

describe('the routine delivery copy stores what the reply stores', () => {
  const delivery = {
    kind: 'chat' as const,
    threadId: base.threadId,
    routineId: 'r1',
    routineName: 'R',
  };
  const routine = (): RunAgentStepInput => ({
    ...withTurns([webTurn()]),
    context: { ...withTurns([webTurn()]).context, routineDelivery: delivery },
  });

  it.each([
    ['off', false],
    ['shadow', false],
    ['enforce', true],
  ] as const)('a context web turn reaches the copy in every mode (%s)', async (mode, complete) => {
    const h = harness([textRes('report')], [allow('ok')], undefined, {
      gateMode: () => Promise.resolve(mode),
    });
    await h.acts.runAgentStep(routine());
    const copy = h.queries.filter((q) => q.sql.includes('INSERT INTO history.interaction_turn'))[1];
    expect(copy?.params[DELIVERY_TAINT]).toEqual(['web']);
    expect(copy?.params[DELIVERY_COMPLETE]).toBe(complete);
  });
});

describe('a room post written mid-step stores the labels of the round that made it', () => {
  const poster: AgentTool = {
    ...tool,
    modelName: 'rooms__post',
    toolRef: 'rooms@1:post',
    toolId: 'rooms',
    action: 'post',
    destination: '',
    credentialHandle: '',
  };
  const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const POST_TAINT = 5;
  const POST_COMPLETE = 7;
  const handler = (sql: string): unknown[] => {
    if (sql.includes('FROM runtime.room r')) return [{ '?column?': 1 }];
    if (sql.includes('room_post_count')) return [{ n: 0 }];
    return sql.includes('INSERT INTO history.interaction_turn') ? [{ role: 'agent' }] : [];
  };

  async function posted(mode: GateMode, step: RunAgentStepInput) {
    const { pool, calls } = fakePool({ handler });
    const h = harness(
      [use('rooms__post', { room_id: ROOM, text: 'hello' }), textRes('done')],
      [allow('ok')],
      undefined,
      { gateMode: () => Promise.resolve(mode), pool },
    );
    await h.acts.runAgentStep({ ...step, tools: [...step.tools, poster] });
    const turns = calls.filter((q) => q.sql.includes('INSERT INTO history.interaction_turn'));
    return turns.find((q) => q.params[1] === base.userId && q.params[2] === ROOM);
  }

  it.each([
    ['off', false],
    ['shadow', false],
    ['enforce', true],
  ] as const)(
    'a context web turn reaches the posted turn in every mode (%s)',
    async (mode, complete) => {
      const row = await posted(mode, withTurns([webTurn()]));
      expect(row?.params[POST_TAINT]).toEqual(['web']);
      expect(row?.params[POST_COMPLETE]).toBe(complete);
    },
  );

  it.each(MODES)('a tainted pin reaches the posted turn in %s', async (mode) => {
    const row = await posted(mode, withPins([true]));
    expect(row?.params[POST_TAINT]).toEqual(['web']);
  });

  it.each(MODES)('a clean context posts no label in %s', async (mode) => {
    const row = await posted(mode, withTurns([{ ...webTurn(), taint: undefined }]));
    expect(row?.params[POST_TAINT]).toEqual([]);
  });
});

describe('the labels the Guard is asked about do not follow what is stored', () => {
  const asked = async (mode: GateMode, step: RunAgentStepInput) => {
    const h = harness([use('echo', {}), textRes('done')], [decided('r')], undefined, {
      gateMode: () => Promise.resolve(mode),
    });
    await h.acts.runAgentStep(step);
    return h.proposed.at(-1)?.taint;
  };
  const cases = [
    ['a context turn labelled web', withTurns([webTurn()])],
    ['a summary turn', withTurns([webTurn({ role: 'user', taintComplete: false })])],
    ['a tainted pin', withPins([true])],
  ] as const;

  it.each(
    cases.flatMap(([name, step]) => [
      ['off', name, step] as const,
      ['shadow', name, step] as const,
    ]),
  )(
    'in %s the proposal after %s carries no label, though the reply stores web',
    async (mode, _name, step) => {
      expect(await asked(mode, step)).toEqual([]);
      expect((await stored(mode, step)).agent).toEqual(['web']);
    },
  );

  it.each(cases)('in enforce the proposal after %s carries web', async (_name, step) => {
    expect(await asked('enforce', step)).toEqual(['web']);
  });
});
