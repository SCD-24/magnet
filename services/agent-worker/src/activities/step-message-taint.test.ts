import { describe, expect, it } from 'vitest';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import { memoryCheckpoint } from './checkpoint.js';
import type { GenerateResult } from './index.js';
import { allow, ask, base, harness, textRes, tool } from './step-harness.js';
import { Outcome } from '@magnet/guard-proto';

const msgTool: AgentTool = {
  ...tool,
  modelName: 'send_agent_message',
  toolRef: 'magnet.send_agent_message',
  toolId: 'magnet',
  version: 0,
  action: 'send_agent_message',
};
const webTool = (id: 'web_fetch' | 'web_search', name: string, arg: string): AgentTool => ({
  ...tool,
  modelName: name,
  toolRef: `${id}@1:run`,
  toolId: id,
  action: 'run',
  destination: '',
  credentialHandle: '',
  destinationArg: arg,
});
const fetchTool = webTool('web_fetch', 'web__fetch', 'url');
const searchTool = webTool('web_search', 'web__search', 'query');
const withTools: RunAgentStepInput = { ...base, tools: [tool, msgTool, fetchTool, searchTool] };

const msgInput = { recipient: '@r', text: 'hello there' };
const useMany = (...uses: [string, object, string][]): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks: uses.map(([name, args, id]) => ({
    block: { case: 'toolUse' as const, value: { id, name, inputJson: JSON.stringify(args) } },
  })),
});
const use = (name: string, args: object, id: string): GenerateResult => useMany([name, args, id]);

function messages(res: StepResult) {
  if (res.kind !== 'agent_messages') throw new Error('expected agent_messages');
  return res;
}

describe('runAgentStep send_agent_message taint', () => {
  it.each([
    ['A1', 'web__fetch', { url: 'https://a.example' }],
    ['A2', 'web__search', { query: 'https://search.example' }],
  ])('%s: carries ["web"] after a %s result', async (_id, name, args) => {
    const h = harness(
      [use(name, args, 'w1'), use('send_agent_message', msgInput, 'm1')],
      [allow('PAGE')],
    );
    const res = messages(await h.acts.runAgentStep(withTools));
    expect(res.calls.map((c) => c.taint)).toEqual([['web']]);
    expect(h.proposed).toHaveLength(1);
    expect(h.proposed.every((p) => p.toolRef !== 'magnet.send_agent_message')).toBe(true);
  });

  it('A3: carries [] when no web result is in the conversation', async () => {
    const h = harness(
      [use('echo', { a: 1 }, 'e1'), use('send_agent_message', msgInput, 'm1')],
      [allow('ok')],
    );
    const res = messages(await h.acts.runAgentStep(withTools));
    expect(res.calls.map((c) => c.taint)).toEqual([[]]);
  });

  it('A3: carries [] on the first round, before any tool result', async () => {
    const h = harness([use('send_agent_message', msgInput, 'm1')], []);
    const res = messages(await h.acts.runAgentStep(withTools));
    expect(res.calls.map((c) => c.taint)).toEqual([[]]);
  });

  it('A6: re-emits ["web"] for a message sent after an approval resume', async () => {
    const h1 = harness(
      [
        use('web__fetch', { url: 'https://a.example' }, 'w1'),
        use('send_agent_message', msgInput, 'm1'),
      ],
      [allow('PAGE')],
    );
    const first = messages(await h1.acts.runAgentStep(withTools));
    expect(first.calls.map((c) => c.taint)).toEqual([['web']]);
    const completed = [
      { type: 'tool_result' as const, toolUseId: 'm1', content: 'sent', isError: false },
    ];
    const h2 = harness([use('send_agent_message', msgInput, 'm2')], []);
    const second = messages(
      await h2.acts.runAgentStep({ ...withTools, resume: { ...first.state, completed } }),
    );
    expect(second.calls.map((c) => c.taint)).toEqual([['web']]);
  });

  it('A6: carries ["web"] from resume.messages after an approval pause', async () => {
    const h1 = harness(
      [use('web__fetch', { url: 'https://a.example' }, 'w1'), use('echo', { a: 1 }, 'e1')],
      [allow('PAGE'), ask('ap1')],
    );
    const paused = await h1.acts.runAgentStep(withTools);
    if (paused.kind !== 'awaiting_approval') throw new Error('expected awaiting_approval');
    const h2 = harness([use('send_agent_message', msgInput, 'm1')], [allow('ok')]);
    const res = messages(await h2.acts.runAgentStep({ ...withTools, resume: paused.state }));
    expect(res.calls.map((c) => c.taint)).toEqual([['web']]);
  });

  it('A4: fetch and send in one response carry [], then ["web"] later', async () => {
    const h1 = harness(
      [
        useMany(
          ['web__fetch', { url: 'https://a.example' }, 'w1'],
          ['send_agent_message', msgInput, 'm1'],
        ),
      ],
      [allow('PAGE')],
    );
    const first = messages(await h1.acts.runAgentStep(withTools));
    expect(first.calls.map((c) => c.taint)).toEqual([[]]);
    const completed = [
      { type: 'tool_result' as const, toolUseId: 'm1', content: 'sent', isError: false },
    ];
    const h2 = harness([use('send_agent_message', msgInput, 'm2')], []);
    const second = messages(
      await h2.acts.runAgentStep({ ...withTools, resume: { ...first.state, completed } }),
    );
    expect(second.calls.map((c) => c.taint)).toEqual([['web']]);
  });

  it('A5: a successful destination_private body from web_fetch still counts as web', async () => {
    const body = JSON.stringify({ error: 'destination_private' });
    const h = harness(
      [
        use('web__fetch', { url: 'http://10.0.0.1' }, 'w1'),
        use('send_agent_message', msgInput, 'm1'),
      ],
      [allow(body)],
    );
    const res = messages(await h.acts.runAgentStep(withTools));
    expect(res.calls.map((c) => c.taint)).toEqual([['web']]);
  });

  it('A5: a Guard BLOCK isError result from web_fetch does not count as web', async () => {
    const h = harness(
      [
        use('web__fetch', { url: 'https://a.example' }, 'w1'),
        use('send_agent_message', msgInput, 'm1'),
      ],
      [{ outcome: Outcome.BLOCK, reason: 'nope' }],
    );
    const res = messages(await h.acts.runAgentStep(withTools));
    expect(res.calls.map((c) => c.taint)).toEqual([[]]);
  });

  it('A7: a checkpoint restore after a web result carries ["web"]', async () => {
    const details = { value: undefined as unknown };
    const h = harness(
      [
        use('web__fetch', { url: 'https://a.example' }, 'w1'),
        new Error('gateway down'),
        use('send_agent_message', msgInput, 'm1'),
      ],
      [allow('PAGE')],
      undefined,
      { checkpoint: (key) => memoryCheckpoint(key, { details }) },
    );
    await expect(h.acts.runAgentStep(withTools)).rejects.toBeDefined();
    const res = messages(await h.acts.runAgentStep(withTools));
    expect(res.calls.map((c) => c.taint)).toEqual([['web']]);
  });

  it('A8: an input without taint (old payload) still yields calls with []', async () => {
    expect(withTools.taint).toBeUndefined();
    const h = harness([use('send_agent_message', msgInput, 'm1')], []);
    const res = messages(await h.acts.runAgentStep(withTools));
    expect(res.calls).toHaveLength(1);
    expect(res.calls[0]?.taint).toEqual([]);
  });
});
