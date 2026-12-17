import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { memoryCheckpoint } from './checkpoint.js';
import type { GenerateResult } from './index.js';
import { computerTool, fake } from './step-computer-harness.js';
import { allow, ask, base, decided, harness, textRes, tool, useRes } from './step-harness.js';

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
/** A connector read: its action's risk class is 'read' and it calls a fixed destination. */
const reader: AgentTool = {
  ...tool,
  modelName: 'crm__lookup',
  toolRef: 'crm@1:lookup',
  toolId: 'crm',
  action: 'lookup',
  destination: 'https://CRM.example/api',
  risk: 'read',
};
const msgTool: AgentTool = {
  ...tool,
  modelName: 'send_agent_message',
  toolRef: 'magnet.send_agent_message',
  toolId: 'magnet',
  action: 'send_agent_message',
};
const delegateTool: AgentTool = {
  ...tool,
  modelName: 'delegate_task',
  toolRef: 'magnet.delegate',
  toolId: 'magnet',
  action: 'delegate_task',
};
const input: RunAgentStepInput = {
  ...base,
  tools: [tool, webFetch, reader, msgTool, delegateTool],
};
const seen = { host: 'old.example', firstSeen: '2020-01-01T00:00:00.000Z', via: 'web__fetch' };

const use = (name: string, args: object, id = 'u0'): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks: [{ block: { case: 'toolUse', value: { id, name, inputJson: JSON.stringify(args) } } }],
});
const fetchUse = (url = 'https://a.example/page') => use('web__fetch', { url });

type H = ReturnType<typeof harness>;

/** Payload of the agent.reply event the step inserted. */
function reply(h: H): Record<string, unknown> {
  const q = h.queries.find(
    (x) =>
      x.sql.includes('INSERT INTO event_log.event') &&
      !['tool.started', 'tool.outcome'].includes(x.params[3] as string),
  );
  return JSON.parse(q?.params[10] as string) as Record<string, unknown>;
}
/** The params of the history insert. */
function turnParams(h: H): unknown[] {
  return (
    h.queries.find((x) => x.sql.includes('INSERT INTO history.interaction_turn'))?.params ?? []
  );
}
const USER_TAINT = 8;
const USER_ORIGIN = 9;
const AGENT_TAINT = 10;
const AGENT_ORIGIN = 11;

/** What the Guard answers GetGateMode with in this test. */
let guardMode = 'off';

/** Run a step whose second round proposes `echo`, so its taint shows the first round's result. */
async function taintAfter(
  first: GenerateResult,
  step: RunAgentStepInput,
  extra?: Parameters<typeof harness>[2],
) {
  const h = harness([first, useRes('echo'), textRes('done')], [decided('r'), allow('ok')], extra, {
    gateMode: () => Promise.resolve(guardMode),
  });
  await h.acts.runAgentStep(step);
  return { h, taint: h.proposed.at(-1)?.taint, replyTaint: reply(h).taint };
}

afterEach(() => {
  guardMode = 'off';
  vi.unstubAllEnvs();
});

const NOT_ENFORCED = [['off'], ['shadow']] as const;

describe.each(NOT_ENFORCED)('a Guard in %s keeps today taint', (mode) => {
  const set = () => {
    guardMode = mode;
  };

  it('(a) a connector read adds no taint', async () => {
    set();
    const { taint, replyTaint } = await taintAfter(use('crm__lookup', {}), input);
    expect(taint).toEqual([]);
    expect(replyTaint).toBeUndefined();
  });

  it('(b) reading a tainted history turn does not mark the reader', async () => {
    set();
    const turns = [{ role: 'agent', text: 'old', createdAt: 't', taint: ['web'] }];
    const step = { ...input, context: { ...input.context, turns } };
    const { taint, replyTaint } = await taintAfter(useRes('echo'), step);
    expect(taint).toEqual([]);
    expect(replyTaint).toBeUndefined();
  });

  it('(c) reading a tainted room turn does not mark the reader', async () => {
    set();
    const turns = [
      {
        role: 'user',
        text: '<untrusted_agent_message>',
        createdAt: 't',
        authorAgentId: 'x',
        taint: ['web'],
      },
    ];
    const step = { ...input, context: { ...input.context, turns } };
    const { taint } = await taintAfter(useRes('echo'), step);
    expect(taint).toEqual([]);
  });

  it('(d) a computer result with an empty content type adds no taint', async () => {
    set();
    const step = { ...input, tools: [...input.tools, computerTool] };
    const { client } = fake('clicked', '');
    const { taint } = await taintAfter(useRes('computer_click'), step, client);
    expect(taint).toEqual([]);
  });

  it('existing web taint is unchanged', async () => {
    set();
    const { taint, replyTaint } = await taintAfter(fetchUse(), input);
    expect(taint).toEqual(['web']);
    expect(replyTaint).toEqual(['web']);
  });
});

describe('a Guard in enforce sets the new taint', () => {
  const enforce = () => {
    guardMode = 'enforce';
  };

  it('(a) a connector read taints the round, and origin sits beside it', async () => {
    enforce();
    const { h, taint, replyTaint } = await taintAfter(use('crm__lookup', {}), input);
    expect(taint).toEqual(['web']);
    expect(replyTaint).toEqual(['web']);
    expect(reply(h).origin).toMatchObject([{ host: 'crm.example', via: 'crm__lookup' }]);
  });

  it('(a) a connector action that is not a read adds nothing', async () => {
    enforce();
    const { h, taint } = await taintAfter(use('echo', {}), input);
    expect(taint).toEqual([]);
    expect(reply(h)).not.toHaveProperty('origin');
  });

  it('(b) reading a tainted history turn marks the reader, so a reload launders nothing', async () => {
    enforce();
    const turns = [{ role: 'agent', text: 'old', createdAt: 't', taint: ['web'] }];
    const step = { ...input, context: { ...input.context, turns } };
    const { h, taint, replyTaint } = await taintAfter(useRes('echo'), step);
    expect(taint).toEqual(['web']);
    expect(replyTaint).toEqual(['web']);
    expect(turnParams(h)[AGENT_TAINT]).toEqual(['web']);
  });

  it('(c) reading a tainted room turn marks the reader', async () => {
    enforce();
    const turns = [
      {
        role: 'user',
        text: '<untrusted_agent_message>',
        createdAt: 't',
        authorAgentId: 'x',
        taint: ['web'],
      },
    ];
    const step = { ...input, context: { ...input.context, turns } };
    const { taint } = await taintAfter(useRes('echo'), step);
    expect(taint).toEqual(['web']);
  });

  it('(d) a computer result with an empty content type taints the round', async () => {
    enforce();
    const step = { ...input, tools: [...input.tools, computerTool] };
    const { client } = fake('clicked', '');
    const { taint } = await taintAfter(useRes('computer_click'), step, client);
    expect(taint).toEqual(['web']);
  });
});

describe('the worker follows the Guard and has no switch of its own', () => {
  const taintedTurns = [{ role: 'agent', text: 'old', createdAt: 't', taint: ['web'] }];
  const reload = { ...input, context: { ...input.context, turns: taintedTurns } };

  it('a worker GATE_MODE changes nothing: the Guard answering off stays off', async () => {
    vi.stubEnv('GATE_MODE', 'enforce');
    guardMode = 'off';
    expect((await taintAfter(use('crm__lookup', {}), input)).taint).toEqual([]);
    expect((await taintAfter(useRes('echo'), reload)).taint).toEqual([]);
  });

  it('flipping only the Guard changes the connector read and the reload', async () => {
    guardMode = 'enforce';
    expect((await taintAfter(use('crm__lookup', {}), input)).taint).toEqual(['web']);
    expect((await taintAfter(useRes('echo'), reload)).taint).toEqual(['web']);
  });

  it.each([
    ['an error', () => Promise.reject(new Error('unreachable'))],
    ['an unknown mode', () => Promise.resolve('bogus')],
  ])('marks as enforce on %s from the Guard', async (_name, gateMode) => {
    for (const [first, step] of [
      [use('crm__lookup', {}), input],
      [useRes('echo'), reload],
    ] as const) {
      const h = harness(
        [first, useRes('echo'), textRes('done')],
        [decided('r'), allow('ok')],
        undefined,
        {
          gateMode,
        },
      );
      await h.acts.runAgentStep(step);
      expect(h.proposed.at(-1)?.taint).toEqual(['web']);
    }
  });

  it('marks a reload as enforce when the worker has no Guard, and the step still replies', async () => {
    const h = harness([textRes('done')], [], undefined, { guardClientFor: undefined });
    await h.acts.runAgentStep(reload);
    expect(reply(h).taint).toEqual(['web']);
  });

  it('a step reads the mode through the cache, not per round or per read', async () => {
    const gateMode = vi.fn(() => Promise.resolve('off'));
    const h = harness(
      [use('crm__lookup', {}), use('crm__lookup', {}), textRes('done')],
      [decided('r'), decided('r')],
      undefined,
      { gateMode },
    );
    await h.acts.runAgentStep(reload);
    expect(gateMode).toHaveBeenCalledTimes(1);
  });

  it('a step with nothing tainted reads the mode once, through the cache, for taint_complete', async () => {
    const gateMode = vi.fn(() => Promise.resolve('off'));
    const h = harness([useRes('echo'), textRes('done')], [allow('ok')], undefined, { gateMode });
    await h.acts.runAgentStep(input);
    expect(gateMode).toHaveBeenCalledTimes(1);
  });
});

describe('origin is recorded in every mode', () => {
  it('a web read puts origin on the reply event and the agent history turn', async () => {
    const h = harness([fetchUse('https://A.example/x'), textRes('done')], [allow('page')]);
    await h.acts.runAgentStep(input);
    const want = [expect.objectContaining({ host: 'a.example', via: 'web__fetch' })];
    expect(reply(h).origin).toEqual(want);
    const params = turnParams(h);
    expect(JSON.parse(params[AGENT_ORIGIN] as string)).toEqual(want);
    expect(params[AGENT_TAINT]).toEqual(['web']);
    expect(JSON.stringify(h.requests)).not.toContain('a.example"');
  });

  it('a proposal after a web read carries the origin as display data, beside the taint', async () => {
    const h = harness(
      [fetchUse('https://A.example/x'), useRes('echo'), textRes('done')],
      [allow('page'), allow('ok')],
    );
    await h.acts.runAgentStep(input);
    const [first, second] = h.proposed;
    expect(JSON.parse(first?.originJson ?? 'null')).toEqual([]);
    expect(JSON.parse(second?.originJson ?? 'null')).toMatchObject([{ host: 'a.example' }]);
    expect(second?.taint).toEqual(['web']);
  });

  it('a connector read records origin in off without any taint', async () => {
    const { h, taint } = await taintAfter(use('crm__lookup', {}), input);
    expect(taint).toEqual([]);
    expect(reply(h).origin).toMatchObject([{ host: 'crm.example' }]);
  });

  it('a refused read records no origin', async () => {
    const h = harness([fetchUse(), textRes('done')], [ask('')]);
    await h.acts.runAgentStep(input);
    expect(reply(h)).not.toHaveProperty('origin');
  });

  it('the user turn stores the inherited taint and origin; the agent turn the merged ones', async () => {
    const h = harness([fetchUse(), textRes('done')], [allow('page')]);
    await h.acts.runAgentStep({ ...input, taint: ['inherited'], origin: [seen] });
    const params = turnParams(h);
    expect(params[USER_TAINT]).toEqual(['inherited']);
    expect(JSON.parse(params[USER_ORIGIN] as string)).toEqual([seen]);
    expect(params[AGENT_TAINT]).toEqual(['web', 'inherited']);
    expect(JSON.parse(params[AGENT_ORIGIN] as string)).toMatchObject([seen, { host: 'a.example' }]);
  });

  it('an untainted step writes empty columns and an unchanged event', async () => {
    const h = harness([textRes('done')], []);
    await h.acts.runAgentStep(input);
    const params = turnParams(h);
    expect(params[AGENT_TAINT]).toEqual([]);
    expect(params[AGENT_ORIGIN]).toBe('[]');
    expect(reply(h)).not.toHaveProperty('taint');
    expect(reply(h)).not.toHaveProperty('origin');
  });

  it('a history turn origin reaches the reader in off, with no taint', async () => {
    const turns = [{ role: 'agent', text: 'old', createdAt: 't', taint: ['web'], origin: [seen] }];
    const h = harness([textRes('done')], []);
    await h.acts.runAgentStep({ ...input, context: { ...input.context, turns } });
    expect(reply(h).origin).toEqual([seen]);
    expect(reply(h)).not.toHaveProperty('taint');
  });
});

describe('origin hand-overs out of a step', () => {
  const send = use('send_agent_message', { recipient: '@r', text: 'hi there' }, 'u1');

  async function secondRound(call: GenerateResult): Promise<StepResult> {
    const h = harness([fetchUse(), call], [allow('page')]);
    return h.acts.runAgentStep(input);
  }

  it('a message call carries the origin of the round', async () => {
    const res = await secondRound(send);
    if (res.kind !== 'agent_messages') throw new Error(res.kind);
    expect(res.calls[0]?.origin).toMatchObject([{ host: 'a.example' }]);
  });

  it('a delegate call carries the origin of the round', async () => {
    const res = await secondRound(use('delegate_task', { recipient: '@r', task: 'do it' }, 'u1'));
    if (res.kind !== 'delegations') throw new Error(res.kind);
    expect(res.calls[0]?.origin).toMatchObject([{ host: 'a.example' }]);
  });

  it('a suspended state keeps the origin, and the resumed step still replies with it', async () => {
    const h = harness([fetchUse(), send, textRes('done')], [allow('page')]);
    const res = await h.acts.runAgentStep(input);
    if (res.kind !== 'agent_messages') throw new Error(res.kind);
    const state = JSON.parse(JSON.stringify(res.state)) as typeof res.state;
    await h.acts.runAgentStep({ ...input, resume: state });
    expect(reply(h).origin).toMatchObject([{ host: 'a.example' }]);
  });

  it('a checkpointed round keeps origin across a retry', async () => {
    const details = { value: undefined as unknown };
    const first = harness([fetchUse(), new Error('boom')], [allow('page')], undefined, {
      checkpoint: (key) => memoryCheckpoint(key, { details }),
    });
    await expect(first.acts.runAgentStep(input)).rejects.toThrow('boom');
    const retry = harness([textRes('done')], [], undefined, {
      checkpoint: (key) => memoryCheckpoint(key, { details }),
    });
    await retry.acts.runAgentStep(input);
    expect(reply(retry).origin).toMatchObject([{ host: 'a.example' }]);
  });
});
