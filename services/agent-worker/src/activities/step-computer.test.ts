import { describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import type { AgentTool } from '@magnet/runtime-contracts';
import { ApplicationFailure } from '@temporalio/activity';
import type { ComputerClient, ExecuteInput } from '../computer/client.js';
import { allow, ask, base, harness, textRes, useRes, ID } from './step-harness.js';

const computerTool: AgentTool = {
  modelName: 'computer_click',
  toolRef: 'computer@1:click',
  toolId: 'c',
  version: 1,
  action: 'click',
  description: 'clicks',
  inputSchema: { type: 'object' },
  destination: 'desktop',
  credentialHandle: 'cred',
};
const input = { ...base, tools: [computerTool] };

function fake(result: string | ConnectError) {
  const calls: ExecuteInput[] = [];
  const client: ComputerClient = {
    executeComputerAction: (i) => {
      calls.push(i);
      if (typeof result !== 'string') return Promise.reject(result);
      return Promise.resolve({ status: 'ok', result: new TextEncoder().encode(result) });
    },
  };
  return { client, calls };
}

const decided = (text: string) => ({
  ...allow(text),
  decisionId: 'dec1',
});

function toolResult(h: ReturnType<typeof harness>) {
  return h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as {
    content: string;
    isError: boolean;
  };
}

describe('computer tool execution after ALLOW', () => {
  it('executes via the runtime and returns its (wrapped) result, not the Guard result', async () => {
    const { client, calls } = fake('screen text');
    const h = harness([useRes('computer_click'), textRes('done')], [decided('guard')], client);
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    expect(calls).toEqual([
      {
        decisionId: 'dec1',
        requestId: 'req0',
        taskId: ID,
        userId: ID,
        agentId: ID,
        toolRef: 'computer@1:click',
        arguments: { a: 1 },
        destination: 'desktop',
        credentialHandle: 'cred',
      },
    ]);
    const v = toolResult(h);
    expect(v.isError).toBe(false);
    expect(v.content).toContain('untrusted');
    expect(v.content).toContain('screen text');
    expect(v.content).not.toContain('guard');
  });

  it('does not call the runtime on ASK or DENY', async () => {
    const { client, calls } = fake('x');
    const h1 = harness([useRes('computer_click')], [ask('ap1')], client);
    await h1.acts.runAgentStep(input);
    const h2 = harness(
      [useRes('computer_click'), textRes('ok')],
      [{ outcome: Outcome.DENY, reason: 'no' }],
      client,
    );
    await h2.acts.runAgentStep(input);
    expect(calls).toHaveLength(0);
  });

  it('executes on resume after approval with the same request id', async () => {
    const { client, calls } = fake('after approval');
    const h1 = harness([useRes('computer_click')], [ask('ap1')], client);
    const first = await h1.acts.runAgentStep(input);
    if (first.kind !== 'awaiting_approval') throw new Error('expected awaiting_approval');
    const h2 = harness([textRes('final')], [decided('g')], client);
    const res = await h2.acts.runAgentStep({ ...input, resume: first.state });
    expect(res.kind).toBe('replied');
    expect(calls[0]).toMatchObject({ decisionId: 'dec1', requestId: 'req0' });
  });

  it('turns a runtime refusal into an error tool result', async () => {
    const { client } = fake(new ConnectError('decision mismatch', Code.FailedPrecondition));
    const h = harness([useRes('computer_click'), textRes('done')], [decided('g')], client);
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    const v = toolResult(h);
    expect(v.isError).toBe(true);
    expect(v.content).toContain('decision mismatch');
  });

  it('waits for the hand-back when the runtime sees the user take the lock after ALLOW', async () => {
    const held = fake(new ConnectError('control_held_by_user', Code.FailedPrecondition));
    const h1 = harness([useRes('computer_click')], [decided('g')], held.client);
    const res = await h1.acts.runAgentStep(input);
    if (res.kind !== 'awaiting_control') throw new Error('expected awaiting_control');
    expect(res.state.pending).toHaveLength(1);
    expect(res.state.pending[0]).toMatchObject({ awaitControl: true, requestId: 'req0' });
    // After the hand-back the action is re-proposed (a fresh request id) and executes.
    const back = fake('clicked');
    const h2 = harness([textRes('final')], [decided('g')], back.client);
    const out = await h2.acts.runAgentStep({ ...input, resume: res.state });
    expect(out.kind).toBe('replied');
    expect(h2.proposed).toHaveLength(1);
    expect(back.calls).toHaveLength(1);
    const v = h2.requests[0]?.messages.at(-1)?.blocks?.[0]?.block.value as { isError: boolean };
    expect(v.isError).toBe(false);
  });

  it('turns a repeated runtime control refusal after the wait into an error result', async () => {
    const held = fake(new ConnectError('control_held_by_user', Code.FailedPrecondition));
    const h1 = harness([useRes('computer_click')], [decided('g')], held.client);
    const res = await h1.acts.runAgentStep(input);
    if (res.kind !== 'awaiting_control') throw new Error('expected awaiting_control');
    const h2 = harness([textRes('final')], [decided('g')], held.client);
    const out = await h2.acts.runAgentStep({ ...input, resume: res.state });
    expect(out.kind).toBe('replied');
    const v = h2.requests[0]?.messages.at(-1)?.blocks?.[0]?.block.value as {
      content: string;
      isError: boolean;
    };
    expect(v.isError).toBe(true);
    expect(v.content).toContain('control_held_by_user');
  });

  it('propagates an unavailable runtime so the activity retries', async () => {
    const { client } = fake(new ConnectError('down', Code.Unavailable));
    const h = harness([useRes('computer_click')], [decided('g')], client);
    await expect(h.acts.runAgentStep(input)).rejects.toThrow(/down/);
  });

  it('fails non-retryably when the runtime is not configured', async () => {
    const h = harness([useRes('computer_click')], [decided('g')]);
    const err: unknown = await h.acts.runAgentStep(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApplicationFailure);
    expect((err as ApplicationFailure).nonRetryable).toBe(true);
  });

  it('leaves non-computer tools on the Guard result', async () => {
    const { client, calls } = fake('x');
    const h = harness([useRes('echo'), textRes('done')], [allow('guard result')], client);
    await h.acts.runAgentStep(base);
    expect(calls).toHaveLength(0);
    expect(toolResult(h).content).toContain('guard result');
  });
});
