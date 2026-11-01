import { describe, expect, it } from 'vitest';
import type { AgentTool, RunAgentStepInput, StepResult } from '@magnet/runtime-contracts';
import type { GenerateResult } from './index.js';
import { allow, base, harness, textRes, tool } from './step-harness.js';

const delegateTool: AgentTool = {
  ...tool,
  modelName: 'delegate_task',
  toolRef: 'magnet.delegate',
  toolId: 'magnet',
  version: 0,
  action: 'delegate_task',
};
const msgTool: AgentTool = {
  ...delegateTool,
  modelName: 'send_agent_message',
  toolRef: 'magnet.send_agent_message',
  action: 'send_agent_message',
};
const withTools: RunAgentStepInput = { ...base, tools: [tool, delegateTool, msgTool] };
const inputA = { recipient: '@a', task: 'research A' };
const inputB = { recipient: '@b', task: 'research B' };

const uses = (...u: [string, string, object][]): GenerateResult => ({
  ...textRes(''),
  stopReason: 'tool_use',
  blocks: u.map(([id, name, args]) => ({
    block: { case: 'toolUse' as const, value: { id, name, inputJson: JSON.stringify(args) } },
  })),
});

function delegations(res: StepResult) {
  if (res.kind !== 'delegations') throw new Error('expected delegations');
  return res;
}

describe('runAgentStep delegate_task', () => {
  it('returns delegations for parallel calls without proposing to the guard', async () => {
    const h = harness([uses(['d1', 'delegate_task', inputA], ['d2', 'delegate_task', inputB])], []);
    const res = delegations(await h.acts.runAgentStep(withTools));
    expect(res.calls).toEqual([
      { toolUseId: 'd1', requestId: 'req0', input: inputA, taint: [] },
      { toolUseId: 'd2', requestId: 'req1', input: inputB, taint: [] },
    ]);
    expect(res.messageCalls).toEqual([]);
    expect(res.approvalIds).toEqual([]);
    expect(res.state.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(h.proposed).toHaveLength(0);
  });

  it('carries message calls and other tool results of the same round', async () => {
    const msg = { recipient: '@r', text: 'hello there' };
    const h = harness(
      [
        uses(
          ['e1', 'echo', { a: 1 }],
          ['d1', 'delegate_task', inputA],
          ['m1', 'send_agent_message', msg],
        ),
      ],
      [allow('ok')],
    );
    const res = delegations(await h.acts.runAgentStep(withTools));
    expect(res.calls.map((c) => c.toolUseId)).toEqual(['d1']);
    expect(res.messageCalls.map((c) => c.toolUseId)).toEqual(['m1']);
    expect(h.proposed.map((p) => p.toolRef)).toEqual(['echo@1:run']);
    expect(res.state.messages.at(-1)?.blocks).toHaveLength(1);
  });

  it('answers a non-object input with an error result and no call', async () => {
    const h = harness([uses(['d1', 'delegate_task', 'oops' as never]), textRes('done')], []);
    const res = await h.acts.runAgentStep(withTools);
    expect(res.kind).toBe('replied');
    const v = h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as { content: string };
    expect(v.content).toBe('invalid tool input');
  });

  it('treats delegate_task as unknown when the tool is not offered', async () => {
    const h = harness([uses(['d1', 'delegate_task', inputA]), textRes('ok')], []);
    const res = await h.acts.runAgentStep(base);
    expect(res.kind).toBe('replied');
    expect(h.proposed).toHaveLength(0);
  });

  it('resume merges delegation results, and child taint reaches the next round', async () => {
    const h1 = harness(
      [uses(['d1', 'delegate_task', inputA], ['d2', 'delegate_task', inputB])],
      [],
    );
    const { state } = delegations(await h1.acts.runAgentStep(withTools));
    const completed = [
      { type: 'tool_result' as const, toolUseId: 'd1', content: 'A done', isError: false },
      {
        type: 'tool_result' as const,
        toolUseId: 'd2',
        content: 'B done',
        isError: false,
        taint: ['web'],
      },
    ];
    const h2 = harness([uses(['m1', 'send_agent_message', { recipient: '@r', text: 'x' }])], []);
    const res = await h2.acts.runAgentStep({ ...withTools, resume: { ...state, completed } });
    expect(h2.proposed).toHaveLength(0);
    const msgs = h2.requests[0]?.messages ?? [];
    expect(msgs.map((m) => m.role)).toEqual([1, 2, 1]);
    const ids = msgs.at(-1)?.blocks?.map((b) => (b.block.value as { toolUseId: string }).toolUseId);
    expect(ids).toEqual(['d1', 'd2']);
    if (res.kind !== 'agent_messages') throw new Error('expected agent_messages');
    expect(res.calls.map((c) => c.taint)).toEqual([['web']]);
  });
});
