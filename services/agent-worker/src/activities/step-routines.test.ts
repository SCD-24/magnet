import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Outcome } from '@magnet/guard-proto';
import type { AgentTool, RoutineActionRequest } from '@magnet/runtime-contracts';
import { fakePool } from '@magnet/db/testing';
import { executeRoutines, ROUTINES_FAILED_TEXT } from '../routines/executor.js';
import type { RoutinesClient } from '../routines/executor.js';
import { allow, ask, base, decided, harness, textRes, useRes } from './step-harness.js';

vi.mock('../routines/executor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../routines/executor.js')>();
  return { ...actual, executeRoutines: vi.fn(actual.executeRoutines) };
});
const execute = vi.mocked(executeRoutines);

const USER = '01HZY000000000000000000AB1';
const AGENT = '01HZY000000000000000000CD2';
const listTool: AgentTool = {
  modelName: 'routines_list',
  toolRef: 'routines@1:list',
  toolId: 'routines',
  version: 1,
  action: 'list',
  description: 'lists routines',
  inputSchema: { type: 'object' },
  destination: 'internal:routines',
  credentialHandle: '',
};
const createTool: AgentTool = {
  ...listTool,
  modelName: 'routines_create',
  toolRef: 'routines@1:create',
  action: 'create',
};
const resumeTool: AgentTool = {
  ...listTool,
  modelName: 'routines_resume',
  toolRef: 'routines@1:resume',
  action: 'resume',
};
const input = {
  ...base,
  ...{ userId: USER, agentId: AGENT },
  tools: [listTool, createTool, resumeTool],
};
const gatewayDown = new Error('gateway down');
const ownerRefusal = { ok: false, text: 'not_found: routine not found' } as const;
const ownerTimeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');

function toolResult(h: ReturnType<typeof harness>) {
  return h.requests[1]?.messages.at(-1)?.blocks?.[0]?.block.value as {
    content: string;
    isError: boolean;
  };
}

describe('routines tool execution after the Guard decides', () => {
  beforeEach(() => {
    execute.mockClear();
  });

  it('runs an ALLOWed call with the step scope and wraps the result as untrusted', async () => {
    execute.mockResolvedValueOnce({ ok: true, result: { routines: [{ id: 'r1' }] } });
    const h = harness([useRes('routines_list'), textRes('done')], [allow('')]);
    await h.acts.runAgentStep({ ...input, unattended: true });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toMatchObject({
      ...{ userId: USER, agentId: AGENT, unattended: true, action: 'list' },
      requestId: h.proposed[0]?.requestId,
    });
    const r = toolResult(h);
    expect(r.isError).toBe(false);
    expect(r.content).toContain('<untrusted_tool_output tool="routines_list">');
    expect(r.content).toContain('{"routines":[{"id":"r1"}]}');
  });

  it.each([
    ['ASK', ask('ap1')],
    ['BLOCK', { outcome: Outcome.BLOCK, reason: 'no' }],
  ])('does not execute on a Guard %s', async (_name, outcome) => {
    const h = harness([useRes('routines_list'), textRes('done')], [outcome]);
    await h.acts.runAgentStep(input);
    expect(execute).not.toHaveBeenCalled();
  });

  it('turns a database error into a tool error after rollback instead of failing the step', async () => {
    const { pool, calls } = fakePool({
      handler: (sql) => {
        if (sql.includes('agent_worker_routines')) return new Error('connection reset');
        return sql.includes('INSERT INTO history.interaction_turn') ? [{ role: 'agent' }] : [];
      },
    });
    const h = harness([useRes('routines_list'), textRes('done')], [allow('')], undefined, { pool });
    const res = await h.acts.runAgentStep(input);
    expect(res.kind).toBe('replied');
    expect(toolResult(h)).toMatchObject({ isError: true, content: ROUTINES_FAILED_TEXT });
    const sql = calls.map((c) => c.sql);
    expect(sql.indexOf('ROLLBACK')).toBeGreaterThan(
      sql.indexOf('SET LOCAL ROLE agent_worker_routines'),
    );
  });
  it('reads routines once per step for the context, and not at all without a routines tool', async () => {
    const role = (q: { sql: string }[]) =>
      q.filter((c) => c.sql.includes('agent_worker_routines')).length;
    const h = harness([useRes('routines_list'), textRes('done')], [allow('')]);
    execute.mockResolvedValueOnce({ ok: true, result: { routines: [] } });
    await h.acts.runAgentStep(input);
    expect(role(h.queries)).toBe(1);
    expect(h.requests).toHaveLength(2);
    const none = harness([textRes('done')], []);
    await none.acts.runAgentStep({ ...input, tools: [] });
    expect(role(none.queries)).toBe(0);
  });

  it('runs the step and says routines could not be loaded when the read fails', async () => {
    const { pool } = fakePool({
      handler: (sql) => {
        if (sql.includes('agent_worker_routines')) return new Error('connection reset');
        return sql.includes('INSERT INTO history.interaction_turn') ? [{ role: 'agent' }] : [];
      },
    });
    const h = harness([textRes('done')], [], undefined, { pool });
    expect((await h.acts.runAgentStep(input)).kind).toBe('replied');
    expect(h.requests[0]?.messages.at(-1)?.text).toContain('Your routines could not be loaded.');
    expect(h.requests[0]?.context).not.toContain('Your routines could not be loaded.');
  });

  describe('whether the call counts as executed', () => {
    /** A later model-round failure is retryable unless an action already committed. */
    const roundTwoFailure = (h: ReturnType<typeof harness>, unattended = false) =>
      h.acts.runAgentStep({ ...input, unattended }).catch((e: unknown) => e);

    it('proposes an unattended create to the Guard and executes nothing on its ASK (#544)', async () => {
      const h = harness([useRes('routines_create'), textRes('done')], [ask('ap1')]);
      const res = await h.acts.runAgentStep({ ...input, unattended: true });
      expect(h.proposed).toHaveLength(1);
      expect(h.proposed[0]).toMatchObject({ toolRef: createTool.toolRef, unattended: true });
      expect(execute).not.toHaveBeenCalled();
      expect(res).toMatchObject({ kind: 'awaiting_approval', approvalIds: ['ap1'] });
    });

    it('executes an unattended create the Guard ALLOWed after a human approved it (#544)', async () => {
      execute.mockResolvedValueOnce({ ok: true, result: { routine: { id: 'r1' } } });
      const h = harness([useRes('routines_create'), textRes('done')], [allow('')]);
      await h.acts.runAgentStep({ ...input, unattended: true });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]?.[0]).toMatchObject({ action: 'create', unattended: true });
      expect(toolResult(h)).toMatchObject({ isError: false });
    });

    it('lets an unattended run resume an existing routine through the Guard (#544)', async () => {
      execute.mockResolvedValueOnce({ ok: true, result: { routine: { id: 'r1', enabled: true } } });
      const h = harness([useRes('routines_resume'), textRes('done')], [allow('')]);
      await h.acts.runAgentStep({ ...input, unattended: true });
      expect(h.proposed[0]).toMatchObject({ toolRef: resumeTool.toolRef, unattended: true });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]?.[0]).toMatchObject({ action: 'resume', unattended: true });
      expect(toolResult(h)).toMatchObject({ isError: false });
    });

    it('stays retryable when the routines call fails without a committed change', async () => {
      execute.mockResolvedValueOnce({ ok: false, text: ROUTINES_FAILED_TEXT });
      const h = harness([useRes('routines_list'), gatewayDown], [allow('')]);
      const err = await roundTwoFailure(h);
      expect(err).not.toMatchObject({ type: 'ToolStepFailedAfterExecution' });
    });

    it.each([
      ['refuses', () => Promise.resolve(ownerRefusal), ownerRefusal.text],
      ['times out', () => Promise.reject(ownerTimeout), ROUTINES_FAILED_TEXT],
    ])(
      'shows a tool error and stays retryable when platform-api %s',
      async (_name, answer, text) => {
        const sent: RoutineActionRequest[] = [];
        const routinesClient: RoutinesClient = {
          executeAction: (req) => {
            sent.push(req);
            return answer();
          },
        };
        const h = harness([useRes('routines_create'), gatewayDown], [decided('')], undefined, {
          routinesClient,
        });
        const err = await roundTwoFailure(h);
        expect(sent).toEqual([
          expect.objectContaining({
            ...{ decisionId: 'dec1', taskId: base.taskId, toolRef: createTool.toolRef },
            ...{ userId: USER, agentId: AGENT, requestId: h.proposed[0]?.requestId },
          }),
        ]);
        expect(toolResult(h)).toMatchObject({ isError: true, content: text });
        expect(err).not.toMatchObject({ type: 'ToolStepFailedAfterExecution' });
      },
    );

    it('becomes non-retryable once a routines call committed', async () => {
      execute.mockResolvedValueOnce({ ok: true, result: { id: 'r1' } });
      const h = harness([useRes('routines_create'), gatewayDown], [allow('')]);
      const err = await roundTwoFailure(h);
      expect(err).toMatchObject({ type: 'ToolStepFailedAfterExecution', nonRetryable: true });
    });
  });
});
