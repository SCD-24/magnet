import { describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import { CONTROL_RETURNED_TEXT } from '@magnet/runtime-contracts';
import type { ComputerClient, ExecuteInput } from '../computer/client.js';
import { allow, ask, base, decided, harness, textRes, useRes, ID } from './step-harness.js';
import { computerTool, fake, toolResult } from './step-computer-harness.js';

const input = { ...base, tools: [computerTool] };
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

describe('computer tool execution after ALLOW', () => {
  it('executes via the runtime and returns its (wrapped) result, not the Guard result', async () => {
    const { client, calls } = fake('screen text');
    const h = harness([useRes('computer_click'), textRes('done')], [decided('guard')], client);
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    expect(calls).toEqual([
      {
        decisionId: 'dec1',
        requestId: expect.stringMatching(ULID) as unknown,
        taskId: ID,
        userId: ID,
        agentId: ID,
        toolRef: 'computer@1:click',
        arguments: { a: 1 },
        destination: 'desktop',
        credentialHandle: 'cred',
        executionToken: 'tok1',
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
    expect(calls[0]).toMatchObject({
      decisionId: 'dec1',
      requestId: first.state.pending[0]?.requestId,
    });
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
    expect(res.state.pending[0]).toMatchObject({ awaitControl: true });
    expect(res.state.pending[0]?.requestId).toMatch(ULID);
    expect(JSON.stringify(res.state.messages)).not.toContain('control_held_by_user');
    // After the hand-back the action is answered, never re-proposed or executed.
    const back = fake('clicked');
    const h2 = harness([textRes('final')], [decided('g')], back.client);
    const out = await h2.acts.runAgentStep({ ...input, resume: res.state });
    expect(out.kind).toBe('replied');
    expect(h2.proposed).toHaveLength(0);
    expect(back.calls).toHaveLength(0);
    const v = h2.requests[0]?.messages.at(-1)?.blocks?.[0]?.block.value;
    expect(v).toMatchObject({ isError: true, content: CONTROL_RETURNED_TEXT });
  });

  it('parks an approval-resumed action the runtime refuses for control and suspends again', async () => {
    const h1 = harness([useRes('computer_click')], [ask('ap1')]);
    const first = await h1.acts.runAgentStep(input);
    if (first.kind !== 'awaiting_approval') throw new Error('expected awaiting_approval');
    const held = fake(new ConnectError('control_held_by_user', Code.FailedPrecondition));
    const h2 = harness([], [decided('g')], held.client);
    const res = await h2.acts.runAgentStep({ ...input, resume: first.state });
    if (res.kind !== 'awaiting_control') throw new Error('expected awaiting_control');
    expect(h2.requests).toHaveLength(0);
    expect(res.state.pending).toEqual([{ ...first.state.pending[0], awaitControl: true }]);
    expect(JSON.stringify(res.state.messages)).not.toContain('control_held_by_user');
  });

  it('keeps a settled result across a re-suspension and answers the parked call after it', async () => {
    const h1 = harness([useRes('computer_click', 'computer_click')], [ask('ap1'), ask('ap2')]);
    const first = await h1.acts.runAgentStep(input);
    if (first.kind !== 'awaiting_approval') throw new Error('expected awaiting_approval');
    expect(first.state.pending).toHaveLength(2);
    let n = 0;
    const client: ComputerClient = {
      executeComputerAction: () =>
        n++ === 0
          ? Promise.resolve({
              status: 'ok',
              result: new TextEncoder().encode('clicked A'),
              alreadyExecuted: false,
            })
          : Promise.reject(new ConnectError('control_held_by_user', Code.FailedPrecondition)),
      executeFileAction: () => Promise.reject(new Error('unexpected executeFileAction')),
    };
    const h2 = harness([], [decided('g')], client);
    const res = await h2.acts.runAgentStep({ ...input, resume: first.state });
    if (res.kind !== 'awaiting_control') throw new Error('expected awaiting_control');
    expect(h2.proposed).toHaveLength(2);
    expect(res.state.pending).toEqual([{ ...first.state.pending[1], awaitControl: true }]);
    const kept = JSON.stringify(res.state.messages.at(-1));
    expect(kept).toContain('clicked A');
    expect(kept).toContain('u0');
    const h3 = harness([textRes('final')], [decided('g')], client);
    const out = await h3.acts.runAgentStep({
      ...input,
      resume: { ...res.state, controlWait: 'released' },
    });
    expect(out.kind).toBe('replied');
    expect(h3.proposed).toHaveLength(0);
    expect(n).toBe(2);
    const msgs = h3.requests[0]?.messages ?? [];
    const values = (role: string) =>
      msgs.flatMap((m) =>
        (m.blocks ?? []).filter((b) => b.block.case === role).map((b) => b.block.value),
      );
    const uses = values('toolUse') as { id: string }[];
    const results = values('toolResult') as { toolUseId: string }[];
    expect(uses.map((u) => u.id)).toEqual(['u0', 'u1']);
    expect(results.map((r) => r.toolUseId).sort()).toEqual(['u0', 'u1']);
    const last = (msgs.at(-1)?.blocks ?? []).map((b) => b.block.value) as {
      toolUseId: string;
      content: string;
      isError: boolean;
    }[];
    expect(last.map((v) => v.toolUseId)).toEqual(['u0', 'u1']);
    expect(last[0]?.content).toContain('clicked A');
    expect(last[1]).toMatchObject({ isError: true, content: CONTROL_RETURNED_TEXT });
  });

  it('propagates an unavailable runtime so the activity retries', async () => {
    const { client } = fake(new ConnectError('down', Code.Unavailable));
    const h = harness([useRes('computer_click')], [decided('g')], client);
    await expect(h.acts.runAgentStep(input)).rejects.toThrow(/down/);
  });

  it('returns the computer_not_configured tool error when the runtime is not configured', async () => {
    const h = harness([useRes('computer_click'), textRes('done')], [decided('g')]);
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    const v = toolResult(h);
    expect(v.isError).toBe(true);
    expect(v.content).toBe('computer_not_configured');
  });

  it('derives the same request id when the activity is retried, a different one per action', async () => {
    const ids: string[] = [];
    for (const args of ['{"a":1}', '{"a":1}', '{"a":2}']) {
      const { client, calls } = fake('x');
      const res = useRes('computer_click');
      const use = res.blocks?.[0]?.block.value as { inputJson: string };
      use.inputJson = args;
      const h = harness([res, textRes('done')], [decided('g')], client);
      await h.acts.runAgentStep(input);
      ids.push(calls[0]?.requestId ?? '');
    }
    expect(ids[0]).toMatch(ULID);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('derives the same connector request id across attempts, a different one per ordinal or args', async () => {
    const proposeIds = async (uses: string[]): Promise<(string | undefined)[]> => {
      const res = useRes('echo', 'echo');
      const blocks = (res.blocks ?? []).map((b) => b.block.value as { inputJson: string });
      uses.forEach((json, i) => {
        if (blocks[i] !== undefined) blocks[i].inputJson = json;
      });
      const h = harness([res, textRes('done')], [allow('ok')]);
      await h.acts.runAgentStep(base);
      return h.proposed.map((p) => p.requestId);
    };
    const [first, second] = await proposeIds(['{"a":1}', '{"a":1}']);
    const [retryFirst, retrySecond] = await proposeIds(['{"a":1}', '{"a":1}']);
    const [, changed] = await proposeIds(['{"a":1}', '{"a":2}']);
    expect(first).toMatch(ULID);
    expect(retryFirst).toBe(first);
    expect(retrySecond).toBe(second);
    expect(second).not.toBe(first);
    expect(changed).not.toBe(second);
  });

  it('gives each tool use in a round its own request id', async () => {
    const { client, calls } = fake('x');
    const h = harness(
      [useRes('computer_click', 'computer_click'), textRes('done')],
      [decided('g')],
      client,
    );
    await h.acts.runAgentStep(input);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.requestId).not.toBe(calls[1]?.requestId);
  });

  it('returns the recorded summary of an already executed action as a success', async () => {
    const client: ComputerClient = {
      executeComputerAction: () =>
        Promise.resolve({
          status: 'executed',
          result: new TextEncoder().encode('recorded summary'),
          alreadyExecuted: true,
        }),
      executeFileAction: () => Promise.reject(new Error('unexpected executeFileAction')),
    };
    const h = harness([useRes('computer_click'), textRes('done')], [decided('g')], client);
    await h.acts.runAgentStep(input);
    const v = toolResult(h);
    expect(v.isError).toBe(false);
    expect(v.content).toContain('recorded summary');
  });

  it('maps each runtime refusal to its own tool error', async () => {
    const seen = new Set<string>();
    for (const reason of ['decision_not_found', 'decision_used']) {
      const { client } = fake(new ConnectError(reason, Code.FailedPrecondition));
      const h = harness([useRes('computer_click'), textRes('done')], [decided('g')], client);
      await h.acts.runAgentStep(input);
      const v = toolResult(h);
      expect(v.isError).toBe(true);
      expect(v.content).toContain(reason);
      seen.add(v.content);
    }
    expect(seen.size).toBe(2);
  });

  it('re-proposes an expired decision once under the same request id, then executes', async () => {
    let n = 0;
    const calls: ExecuteInput[] = [];
    const client: ComputerClient = {
      executeComputerAction: (i) => {
        calls.push(i);
        n += 1;
        if (n === 1)
          return Promise.reject(new ConnectError('decision_expired', Code.FailedPrecondition));
        return Promise.resolve({
          status: 'executed',
          result: new TextEncoder().encode('ok'),
          alreadyExecuted: false,
        });
      },
      executeFileAction: () => Promise.reject(new Error('unexpected executeFileAction')),
    };
    const h = harness(
      [useRes('computer_click'), textRes('done')],
      [decided('first'), { ...decided('second'), decisionId: 'dec2', executionToken: 'tok2' }],
      client,
    );
    await h.acts.runAgentStep(input);
    expect(h.proposed).toHaveLength(2);
    expect(h.proposed[1]?.requestId).toBe(h.proposed[0]?.requestId);
    expect(calls.map((c) => c.decisionId)).toEqual(['dec1', 'dec2']);
    expect(calls.map((c) => c.executionToken)).toEqual(['tok1', 'tok2']);
    expect(toolResult(h).isError).toBe(false);
  });

  it('turns a token refusal into a tool error without re-proposing or showing the token', async () => {
    for (const reason of ['token_missing', 'token_invalid', 'token_mismatch']) {
      const { client, calls } = fake(new ConnectError(reason, Code.FailedPrecondition));
      const h = harness([useRes('computer_click'), textRes('done')], [decided('g')], client);
      await h.acts.runAgentStep(input);
      const v = toolResult(h);
      expect(v.isError).toBe(true);
      expect(v.content).toContain(reason);
      expect(v.content).toContain('nothing ran');
      expect(v.content).not.toContain('tok1');
      expect(h.proposed).toHaveLength(1);
      expect(calls).toHaveLength(1);
    }
  });

  it('retries an expired decision only once', async () => {
    const { client, calls } = fake(new ConnectError('decision_expired', Code.FailedPrecondition));
    const h = harness([useRes('computer_click'), textRes('done')], [decided('g')], client);
    await h.acts.runAgentStep(input);
    expect(h.proposed).toHaveLength(2);
    expect(calls).toHaveLength(2);
    const v = toolResult(h);
    expect(v.isError).toBe(true);
    expect(v.content).toContain('decision_expired');
  });

  it('leaves non-computer tools on the Guard result', async () => {
    const { client, calls } = fake('x');
    const h = harness([useRes('echo'), textRes('done')], [allow('guard result')], client);
    await h.acts.runAgentStep(base);
    expect(calls).toHaveLength(0);
    expect(toolResult(h).content).toContain('guard result');
    expect(toolResult(h).isError).toBe(false);
  });

  it('answers a replayed connector ALLOW with an already_executed error and counts it as executed', async () => {
    const h = harness(
      [useRes('echo'), new Error('model down')],
      [{ outcome: Outcome.ALLOW, replayed: true }],
    );
    const err: unknown = await h.acts.runAgentStep(base).catch((e: unknown) => e);
    expect(toolResult(h)).toMatchObject({
      isError: true,
      content: 'already_executed: this action ran in an earlier attempt; its result is unavailable',
    });
    expect(err).toMatchObject({ type: 'ToolStepFailedAfterExecution', nonRetryable: true });
  });
});
