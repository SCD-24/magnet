import { describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { AgentTool } from '@magnet/runtime-contracts';
import type { GenerateResult } from './index.js';
import { ask, base, decided, harness, ID, textRes } from './step-harness.js';
import type { HarnessExtra } from './step-harness.js';
import { fake } from './step-computer-harness.js';

const execTool: AgentTool = {
  modelName: 'computer_exec',
  toolRef: 'computer@1:exec',
  toolId: 'c',
  version: 1,
  action: 'exec',
  description: 'runs',
  inputSchema: { type: 'object' },
  destination: 'internal:computer',
  credentialHandle: 'cred',
};
const clickTool: AgentTool = {
  ...execTool,
  modelName: 'computer_click',
  toolRef: 'computer@1:click',
  action: 'click',
};
const input = { ...base, tools: [execTool, clickTool] };
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** A model reply with one use of `name` carrying `args`. */
const use = (name: string, args: object): GenerateResult => ({
  text: '',
  model: 'm',
  inputTokens: 1,
  outputTokens: 2,
  stopReason: 'tool_use',
  blocks: [
    { block: { case: 'toolUse', value: { id: 'u0', name, inputJson: JSON.stringify(args) } } },
  ],
});
const exec = (extra: object = {}) =>
  use('computer_exec', { command: 'git clone x', timeout_s: 60, ...extra });

describe('exec with_secret closes its secret window when the command ends', () => {
  it('closes once, under the request id the exec ran with, after a result', async () => {
    const { client, calls } = fake('cloned');
    const h = harness([exec({ with_secret: 'gh-token' }), textRes('done')], [decided('g')], client);
    expect((await h.acts.runAgentStep(input)).kind).toBe('replied');
    expect(calls).toHaveLength(1);
    expect(h.closed).toEqual([{ taskId: ID, execId: calls[0]?.requestId }]);
    expect(h.closed[0]?.execId).toMatch(ULID);
    expect(h.closed[0]?.execId).toBe(h.proposed[0]?.requestId);
  });

  it('closes after a runtime error that fails the step, and after a timeout error', async () => {
    for (const err of [
      new Error('runtime down'),
      new ConnectError('deadline', Code.DeadlineExceeded),
    ]) {
      const { client } = fake(err as ConnectError);
      const h = harness([exec({ with_secret: 'gh-token' })], [decided('g')], client);
      await expect(h.acts.runAgentStep(input)).rejects.toThrow();
      expect(h.closed).toHaveLength(1);
      expect(h.closed[0]?.execId).toBe(h.proposed[0]?.requestId);
    }
  });

  it('closes after a TIMED OUT result of the command', async () => {
    const { client } = fake('TIMED OUT after 60s');
    const h = harness([exec({ with_secret: 'k' }), textRes('done')], [decided('g')], client);
    await h.acts.runAgentStep(input);
    expect(h.closed).toHaveLength(1);
  });

  it('closes when the runtime refuses because the user holds control (nothing ran)', async () => {
    const held = fake(new ConnectError('control_held_by_user', Code.FailedPrecondition));
    const h = harness([exec({ with_secret: 'k' })], [decided('g')], held.client);
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('awaiting_control');
    expect(h.closed).toHaveLength(1);
    expect(h.closed[0]?.execId).toBe(h.proposed[0]?.requestId);
  });

  it('closes once when the decision expired and the exec was proposed again', async () => {
    let n = 0;
    const calls: string[] = [];
    const client = {
      executeComputerAction: (i: { requestId: string }) => {
        calls.push(i.requestId);
        if (n++ === 0) {
          return Promise.reject(new ConnectError('decision_expired', Code.FailedPrecondition));
        }
        return Promise.resolve({
          status: 'ok',
          result: new TextEncoder().encode('ok'),
          alreadyExecuted: false,
        });
      },
      executeFileAction: () => Promise.reject(new Error('unexpected executeFileAction')),
    };
    const h = harness([exec({ with_secret: 'k' }), textRes('done')], [decided('g')], client);
    await h.acts.runAgentStep(input);
    expect(h.proposed).toHaveLength(2);
    expect(calls[1]).toBe(calls[0]);
    expect(h.closed).toEqual([{ taskId: ID, execId: calls[0] }]);
  });

  it('is not called for an exec without with_secret, or for another action', async () => {
    const plain = fake('ok');
    const h1 = harness([exec(), textRes('done')], [decided('g')], plain.client);
    await h1.acts.runAgentStep(input);
    const other = fake('ok');
    const h2 = harness(
      [use('computer_click', { with_secret: 'k' }), textRes('done')],
      [decided('g')],
      other.client,
    );
    await h2.acts.runAgentStep(input);
    expect(plain.calls).toHaveLength(1);
    expect(other.calls).toHaveLength(1);
    expect(h1.closed).toEqual([]);
    expect(h2.closed).toEqual([]);
  });

  it('is not called when the Guard did not allow the exec', async () => {
    const { client, calls } = fake('x');
    const h = harness([exec({ with_secret: 'k' })], [ask('ap1')], client);
    await h.acts.runAgentStep(input);
    expect(calls).toHaveLength(0);
    expect(h.closed).toEqual([]);
  });

  it('logs a failed close without the value and keeps the tool result', async () => {
    const warn = vi.fn();
    const extra: HarnessExtra = {
      logger: { warn },
      closeSecretWindows: () => Promise.reject(new Error('guard unreachable')),
    };
    const { client } = fake('cloned');
    const h = harness(
      [exec({ with_secret: 'gh-token' }), textRes('done')],
      [decided('g')],
      client,
      extra,
    );
    expect((await h.acts.runAgentStep(input)).kind).toBe('replied');
    // Other warnings (the step's own) may be logged; exactly one is the failed close.
    expect(warn.mock.calls.filter((c) => c[1] === 'secret_window.close_failed')).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ secret: 'gh-token', error: 'guard unreachable' }),
      'secret_window.close_failed',
    );
    const result = h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as { isError: boolean };
    expect(result.isError).toBe(false);
  });
});
