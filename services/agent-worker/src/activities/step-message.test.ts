import { describe, expect, it } from 'vitest';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import type { GenerateResult } from './index.js';
import { allow, ask, base, harness, textRes, tool } from './step-harness.js';

const msgTool: AgentTool = {
  ...tool,
  modelName: 'send_agent_message',
  toolRef: 'magnet.send_agent_message',
  toolId: 'magnet',
  version: 0,
  action: 'send_agent_message',
};
const msgInput = { recipient: '@r', text: 'hello there' };
const msgUse = (id: string, name: string, inputJson: string) => ({
  block: { case: 'toolUse' as const, value: { id, name, inputJson } },
});
const msgRes = (...blocks: ReturnType<typeof msgUse>[]): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks,
});
const withMsg: RunAgentStepInput = { ...base, tools: [tool, msgTool] };

function messages(res: StepResult) {
  if (res.kind !== 'agent_messages') throw new Error('expected agent_messages');
  return res;
}

describe('runAgentStep send_agent_message', () => {
  it('returns agent_messages without proposing to the guard', async () => {
    const h = harness([msgRes(msgUse('m1', 'send_agent_message', JSON.stringify(msgInput)))], []);
    const res = messages(await h.acts.runAgentStep(withMsg));
    expect(res.calls).toEqual([{ toolUseId: 'm1', requestId: 'req0', input: msgInput, taint: [] }]);
    expect(res.approvalIds).toEqual([]);
    expect(res.state.pending).toEqual([]);
    expect(res.state.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(h.proposed).toHaveLength(0);
    expect(h.requests).toHaveLength(1);
  });

  it('mixes with another tool: other tool proposed, message call collected', async () => {
    const h = harness(
      [
        msgRes(
          msgUse('e1', 'echo', '{"a":1}'),
          msgUse('m1', 'send_agent_message', JSON.stringify(msgInput)),
          msgUse('e2', 'echo', '{"a":2}'),
        ),
      ],
      [allow('ok'), ask('ap9')],
    );
    const res = messages(await h.acts.runAgentStep(withMsg));
    expect(h.proposed.map((p) => p.toolRef)).toEqual(['echo@1:run', 'echo@1:run']);
    expect(res.calls.map((c) => c.toolUseId)).toEqual(['m1']);
    expect(res.calls[0]?.requestId).toBe('req1');
    expect(res.approvalIds).toEqual(['ap9']);
    expect(res.state.pending.map((p) => p.toolUseId)).toEqual(['e2']);
    expect(res.state.messages.at(-1)?.blocks).toHaveLength(1);
  });

  it('answers a non-object input with an error tool_result and no call', async () => {
    const h = harness([msgRes(msgUse('m1', 'send_agent_message', '"hi"')), textRes('done')], []);
    const res = await h.acts.runAgentStep(withMsg);
    expect(res.kind).toBe('replied');
    expect(h.proposed).toHaveLength(0);
    const v = h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as {
      content: string;
      isError: boolean;
    };
    expect(v).toMatchObject({ content: 'invalid tool input', isError: true });
  });

  it('answers a not-available error when send_agent_message is not offered', async () => {
    const h = harness(
      [msgRes(msgUse('m1', 'send_agent_message', JSON.stringify(msgInput))), textRes('ok')],
      [],
    );
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
    const v = h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as { content: string };
    expect(v.content).toBe('send_agent_message is not available');
  });

  it('resume appends state.completed tool_results to the conversation', async () => {
    const h1 = harness([msgRes(msgUse('m1', 'send_agent_message', JSON.stringify(msgInput)))], []);
    const { state } = messages(await h1.acts.runAgentStep(withMsg));
    const completed = [
      {
        type: 'tool_result' as const,
        toolUseId: 'm1',
        content: 'sent',
        isError: false,
      },
    ];
    const h2 = harness([textRes('final')], []);
    const res = await h2.acts.runAgentStep({ ...withMsg, resume: { ...state, completed } });
    expect(res.kind).toBe('replied');
    const msgs = h2.requests[0]?.messages ?? [];
    expect(msgs.map((m) => m.role)).toEqual([1, 2, 1]);
    const v = msgs.at(-1)?.blocks?.[0]?.block.value as {
      toolUseId: string;
      content: string;
      isError: boolean;
    };
    expect(v).toEqual({ toolUseId: 'm1', content: 'sent', isError: false });
    expect(h2.proposed).toHaveLength(0);
  });
});
