import { describe, expect, it } from 'vitest';
import type { AgentTool, GateMode, RunAgentStepInput } from '@magnet/runtime-contracts';
import type { GenerateResult } from './index.js';
import { allow, base, decided, harness, textRes, tool } from './step-harness.js';
import { computerTool, fake } from './step-computer-harness.js';

const recorder: AgentTool = {
  ...tool,
  modelName: 'decision__record',
  toolRef: 'decision@1:record',
  toolId: 'decision',
  action: 'record',
  destination: 'internal:decision',
  credentialHandle: '',
  risk: 'write-reversible',
};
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
  modelName: 'linkedin_jobs__read',
  toolRef: 'linkedin_jobs@1:read',
  toolId: 'linkedin_jobs',
  action: 'read',
  destination: 'https://www.linkedin.com',
  credentialHandle: '',
  risk: 'read',
};
const mcpRead: AgentTool = {
  ...tool,
  modelName: 'srv__lookup',
  toolRef: 'mcp_SRV_lookup@1:run',
  toolId: 'mcp_SRV_lookup',
  destination: 'https://mcp.example/x',
  credentialHandle: '',
  risk: 'read',
};

const readPage: AgentTool = {
  ...computerTool,
  modelName: 'computer_read_page',
  toolRef: 'computer@1:read_page',
  action: 'read_page',
};

const MODES: GateMode[] = ['off', 'shadow', 'enforce'];
const TAINT_PARAM = 5;
const human: RunAgentStepInput = {
  ...base,
  tools: [recorder, webFetch, reader, mcpRead, readPage],
  taintComplete: true,
};

const call = (id: string, name: string, args: object) => ({
  block: { case: 'toolUse' as const, value: { id, name, inputJson: JSON.stringify(args) } },
});
const round = (...blocks: ReturnType<typeof call>[]): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks,
});
const record = () => call('d1', 'decision__record', { text: 'use Postgres' });

const turn = (extra: object = {}) => ({
  role: 'agent',
  text: 'old',
  createdAt: 't',
  taint: ['web'],
  taintComplete: true,
  ...extra,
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

async function recorded(
  mode: GateMode,
  step: RunAgentStepInput,
  responses: GenerateResult[] = [round(record()), textRes('done')],
  outcomes = [allow('ok')],
) {
  const h = harness(responses, outcomes, undefined, { gateMode: () => Promise.resolve(mode) });
  await h.acts.runAgentStep(step);
  const insert = h.queries.find((q) => q.sql.includes('INSERT INTO runtime.decision_record'));
  return { h, taint: insert?.params[TAINT_PARAM], params: insert?.params };
}

describe('labels stored on a decision record, by gate mode', () => {
  it.each(MODES)('a context turn labelled web stores web (%s)', async (mode) => {
    expect((await recorded(mode, withTurns([turn()]))).taint).toEqual(['web']);
  });

  it.each(MODES)('a summary turn stores web (%s)', async (mode) => {
    const summary = turn({ role: 'user', taintComplete: false });
    expect((await recorded(mode, withTurns([summary]))).taint).toEqual(['web']);
  });

  it.each(MODES)('a tainted pin stores web (%s)', async (mode) => {
    expect((await recorded(mode, withPins([false, true]))).taint).toEqual(['web']);
  });

  it.each(MODES)('a context turn with no labels and no flag stores web (%s)', async (mode) => {
    const unlabelled = { ...turn(), taint: undefined, taintComplete: undefined };
    expect((await recorded(mode, withTurns([unlabelled]))).taint).toEqual(['web']);
  });

  it.each(MODES)('a clean context and a clean round store no label (%s)', async (mode) => {
    const clean = { ...turn(), taint: undefined };
    expect((await recorded(mode, withTurns([clean]))).taint).toEqual([]);
  });

  it.each(MODES)('a web_fetch result earlier in the round stores web (%s)', async (mode) => {
    const out = await recorded(
      mode,
      human,
      [
        round(call('f1', 'web__fetch', { url: 'https://a.example/p' })),
        round(record()),
        textRes('x'),
      ],
      [decided('page'), allow('ok')],
    );
    expect(out.taint).toEqual(['web']);
  });

  it.each(MODES)(
    'a context turn with empty labels and no completeness stores web (%s)',
    async (mode) => {
      const unknown = turn({ taint: [], taintComplete: false });
      expect((await recorded(mode, withTurns([unknown]))).taint).toEqual(['web']);
    },
  );

  it.each(MODES)('a context turn with empty labels and no flag stores web (%s)', async (mode) => {
    const unknown = { ...turn({ taint: [] }), taintComplete: undefined };
    expect((await recorded(mode, withTurns([unknown]))).taint).toEqual(['web']);
  });

  it.each(MODES)('a waking turn not known complete stores web (%s)', async (mode) => {
    const wake = withTurns([turn({ taint: [] })]);
    const waking = { ...wake, taintComplete: undefined };
    expect((await recorded(mode, waking)).taint).toEqual(['web']);
  });

  it.each(MODES)('a waking turn known incomplete stores web (%s)', async (mode) => {
    const waking = { ...human, taintComplete: false };
    expect((await recorded(mode, waking)).taint).toEqual(['web']);
  });

  it.each(MODES)('a connector read result earlier in the round stores web (%s)', async (mode) => {
    for (const name of ['linkedin_jobs__read', 'srv__lookup']) {
      const out = await recorded(
        mode,
        human,
        [round(call('r1', name, {})), round(record()), textRes('x')],
        [decided('posting'), allow('ok')],
      );
      expect(out.taint).toEqual(['web']);
    }
  });

  it.each(MODES)('a resume from a state of unknown labels stores web (%s)', async (mode) => {
    const resumed = {
      ...human,
      resume: { messages: [{ role: 'user' as const, blocks: [] }], pending: [] },
    };
    const out = await recorded(mode, resumed, [round(record()), textRes('done')]);
    expect(out.taint).toEqual(['web']);
  });

  it.each(MODES)('takes the ids of the task, never the tool input (%s)', async (mode) => {
    const out = await recorded(mode, human);
    expect(out.params?.slice(1, 5)).toEqual([
      base.userId,
      base.threadId,
      base.agentId,
      'use Postgres',
    ]);
  });

  it.each(MODES)('refuses stray agent_id and thread_id and writes no row (%s)', async (mode) => {
    const stray = call('d1', 'decision__record', {
      text: 'x',
      agent_id: '01J0000000000000000000000B',
      thread_id: '01J0000000000000000000000C',
    });
    const out = await recorded(mode, human, [round(stray), textRes('done')]);
    expect(out.params).toBeUndefined();
  });
});

describe('labels stored on a decision record after a computer read, by gate mode', () => {
  const stored = async (mode: GateMode, responses: GenerateResult[]) => {
    const { client } = fake('page text', 'text/plain');
    const h = harness(responses, [decided('page'), allow('ok')], client, {
      gateMode: () => Promise.resolve(mode),
    });
    await h.acts.runAgentStep(human);
    return h.queries.find((q) => q.sql.includes('INSERT INTO runtime.decision_record'))?.params[
      TAINT_PARAM
    ];
  };

  it.each(MODES)('a computer read in an earlier round stores web (%s)', async (mode) => {
    const rounds = [round(call('p1', 'computer_read_page', {})), round(record()), textRes('x')];
    expect(await stored(mode, rounds)).toEqual(['web']);
  });

  it.each(MODES)('a computer read in the same batch stores no label (%s)', async (mode) => {
    const batch = round(call('p1', 'computer_read_page', {}), record());
    expect(await stored(mode, [batch, textRes('x')])).toEqual([]);
  });
});
