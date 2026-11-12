import { describe, expect, it } from 'vitest';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { memoryCheckpoint } from './checkpoint.js';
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
const fetchTool: AgentTool = {
  ...tool,
  modelName: 'web__fetch',
  toolRef: 'web_fetch@1:run',
  toolId: 'web_fetch',
  action: 'run',
  destination: '',
  credentialHandle: '',
  destinationArg: 'url',
};
const plain: RunAgentStepInput = { ...base, tools: [tool, msgTool, fetchTool] };
const inherited: RunAgentStepInput = { ...plain, taint: ['web'] };

const use = (name: string, args: object, id: string): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks: [{ block: { case: 'toolUse', value: { id, name, inputJson: JSON.stringify(args) } } }],
});
const send = (id: string) => use('send_agent_message', { recipient: '@r', text: 'hi there' }, id);

function messages(res: StepResult) {
  if (res.kind !== 'agent_messages') throw new Error('expected agent_messages');
  return res;
}

/** Payload of the agent.reply event the step inserted. */
function replyPayload(h: ReturnType<typeof harness>): Record<string, unknown> {
  const q = h.queries.find(
    (x) => x.sql.includes('INSERT INTO event_log.event') && x.params[3] !== 'tool.started',
  );
  return JSON.parse(q?.params[10] as string) as Record<string, unknown>;
}

describe('runAgentStep inherited taint', () => {
  it('D1: a write-tool proposal carries the inherited taint with no web result', async () => {
    const h = harness([useRes('echo'), textRes('done')], [allow('ok')]);
    await h.acts.runAgentStep(inherited);
    expect(h.proposed.map((p) => p.taint)).toEqual([['web']]);
  });

  it('D1: the inherited taint survives an approval resume', async () => {
    const h1 = harness([useRes('echo')], [ask('ap1')]);
    const paused = await h1.acts.runAgentStep(inherited);
    if (paused.kind !== 'awaiting_approval') throw new Error('expected awaiting_approval');
    const h2 = harness([textRes('final')], [allow('res')]);
    await h2.acts.runAgentStep({ ...inherited, resume: paused.state });
    expect(h2.proposed.map((p) => p.taint)).toEqual([['web']]);
  });

  it('D1: the inherited taint survives a checkpoint restore', async () => {
    const details = { value: undefined as unknown };
    const h = harness(
      [useRes('echo'), new Error('gateway down'), useRes('echo'), textRes('done')],
      [allow('ok')],
      undefined,
      { checkpoint: (key) => memoryCheckpoint(key, { details }) },
    );
    await expect(h.acts.runAgentStep(inherited)).rejects.toBeDefined();
    await h.acts.runAgentStep(inherited);
    expect(h.proposed.map((p) => p.taint)).toEqual([['web'], ['web']]);
  });

  it('D2/D4: send_agent_message carries the inherited taint with no web result', async () => {
    const h = harness([send('m1')], []);
    const res = messages(await h.acts.runAgentStep(inherited));
    expect(res.calls.map((c) => c.taint)).toEqual([['web']]);
  });

  it('D2/D4: inherited and web-derived taint unite without duplicates', async () => {
    const h = harness(
      [use('web__fetch', { url: 'https://a.example' }, 'w1'), send('m1')],
      [allow('PAGE')],
    );
    const res = messages(await h.acts.runAgentStep(inherited));
    expect(res.calls.map((c) => c.taint)).toEqual([['web']]);
    expect(h.proposed.map((p) => p.taint)).toEqual([['web']]);
  });

  it('D3: a step with no inherited taint and no web result stays untainted', async () => {
    const h = harness([useRes('echo'), send('m1')], [allow('ok')]);
    const res = messages(await h.acts.runAgentStep(plain));
    expect(res.calls.map((c) => c.taint)).toEqual([[]]);
    expect(h.proposed.map((p) => p.taint)).toEqual([[]]);
  });

  it('D3: an empty inherited taint array stays untainted', async () => {
    const h = harness([send('m1')], []);
    const res = messages(await h.acts.runAgentStep({ ...plain, taint: [] }));
    expect(res.calls.map((c) => c.taint)).toEqual([[]]);
  });
});

describe('runAgentStep agent.reply taint', () => {
  it('puts an inherited taint on the agent.reply payload', async () => {
    const h = harness([textRes('answer')], []);
    await h.acts.runAgentStep(inherited);
    expect(replyPayload(h)).toMatchObject({ text: 'answer', taint: ['web'] });
  });

  it('puts a web-result taint on the agent.reply payload', async () => {
    const h = harness(
      [use('web__fetch', { url: 'https://a.example' }, 'w1'), textRes('answer')],
      [allow('PAGE')],
    );
    await h.acts.runAgentStep(plain);
    expect(replyPayload(h)).toMatchObject({ text: 'answer', taint: ['web'] });
  });

  it('omits the taint key from an untainted agent.reply payload', async () => {
    const h = harness([useRes('echo'), textRes('answer')], [allow('ok')]);
    await h.acts.runAgentStep(plain);
    const payload = replyPayload(h);
    expect(payload).toMatchObject({ text: 'answer' });
    expect('taint' in payload).toBe(false);
  });
});
