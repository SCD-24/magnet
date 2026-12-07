import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApplicationFailure } from '@temporalio/workflow';
import { workflowIdFor } from '@magnet/runtime-contracts';
import type {
  CollectDelegationResultInput,
  PrepareDelegationInput,
  PrepareDelegationResult,
  RunAgentStepInput,
} from '@magnet/runtime-contracts';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import {
  type DelegationHarness,
  startDelegationHarness,
} from './task-workflow-delegation-harness.js';
import { TASK_CANCEL_SIGNAL } from './task-cancel.js';

const ORIGIN = [{ host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' }];

describe.skipIf(!temporalEnabled)('taskWorkflow delegations', () => {
  let h: DelegationHarness;
  let tag = 0;
  beforeAll(async () => {
    h = await startDelegationHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    tag += 1;
    h.statuses.length = 0;
    h.cancelled.length = 0;
    h.step.inputs.length = 0;
    h.prepare.inputs.length = 0;
    h.collect.inputs.length = 0;
    h.wrapUp.inputs.length = 0;
    h.collect.impl = (i) =>
      Promise.resolve({
        content: `${i.outcome}:${i.childTaskId}`,
        isError: i.outcome !== 'completed',
        ...(i.outcome === 'completed' ? { taint: ['web'], origin: ORIGIN } : {}),
      });
  });

  const STATE = { messages: [], pending: [] };
  /** Child task id of request `rq` in this test; unique so REJECT_DUPLICATE never trips. */
  const child = (rq: string): string => `C${String(tag)}-${rq}`;
  const call = (rq: string) => ({
    ...{ toolUseId: `TU-${rq}`, requestId: rq, input: { task: 't' } },
    origin: ORIGIN,
  });
  const delegated = (rq: string): PrepareDelegationResult => ({
    status: 'delegated',
    messageId: `M-${rq}`,
    childTaskId: child(rq),
    recipientAgentId: `B-${rq}`,
    childInput: {
      ...{ taskId: child(rq), userId: 'U', ownerAgentId: `B-${rq}`, threadId: `M-${rq}` },
      ...{ sourceEventId: `EV-${rq}`, mode: 'normal', userText: 'framed task', origin: ORIGIN },
    },
  });
  const byRequest = (i: PrepareDelegationInput): Promise<PrepareDelegationResult> =>
    Promise.resolve(delegated(i.requestId));
  type ChildStep = (i: RunAgentStepInput) => Promise<unknown>;
  const replies: ChildStep = (i) => Promise.resolve({ kind: 'replied', replyEventId: i.taskId });
  /** Waits on an approval for a day: longer than the 60-minute delegation wait. */
  const hangs: ChildStep = () =>
    Promise.resolve({ kind: 'awaiting_approval', approvalIds: ['NEVER'], state: STATE });

  /** The coordinator delegates `rqs` once, then replies; children run `children[rq]`. */
  const coordinator =
    (rqs: string[], children: Record<string, ChildStep>, extra: object = {}) =>
    (i: RunAgentStepInput): Promise<unknown> => {
      if (i.taskId !== 'T') {
        const rq = Object.keys(children).find((k) => child(k) === i.taskId) ?? '';
        return (children[rq] ?? replies)(i);
      }
      if (i.resume !== undefined) return Promise.resolve({ kind: 'replied', replyEventId: 'R' });
      const calls = rqs.map(call);
      return Promise.resolve({
        ...{ kind: 'delegations', calls, messageCalls: [], approvalIds: [], state: STATE },
        ...extra,
      });
    };
  const coordinatorResume = () => h.step.inputs.filter((i) => i.taskId === 'T')[1]?.resume;
  const outcomes = (): Pick<CollectDelegationResultInput, 'childTaskId' | 'outcome'>[] =>
    h.collect.inputs
      .map(({ childTaskId, outcome }) => ({ childTaskId, outcome }))
      .sort((a, b) => a.childTaskId.localeCompare(b.childTaskId));

  it(
    'runs two children and resumes once with both results',
    async () => {
      h.prepare.impl = byRequest;
      const msg = {
        toolUseId: 'TU-msg',
        requestId: 'RQ-msg',
        input: { recipient: 'x', text: 'y' },
      };
      h.step.impl = coordinator(['RQ1', 'RQ2'], {}, { messageCalls: [msg] });
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'R' });
      expect(h.step.inputs.filter((i) => i.taskId === 'T')).toHaveLength(2);
      expect(coordinatorResume()).toEqual({
        ...STATE,
        completed: [
          {
            type: 'tool_result',
            toolUseId: 'TU-msg',
            content: 'message sent (id M)',
            isError: false,
          },
          ...['RQ1', 'RQ2'].map((rq) => ({
            ...{ type: 'tool_result', toolUseId: `TU-${rq}`, isError: false, taint: ['web'] },
            origin: ORIGIN,
            content: `completed:${child(rq)}`,
          })),
        ],
      });
      expect(h.prepare.inputs[0]).toMatchObject({
        taskId: 'T',
        senderAgentId: 'A',
        threadId: 'TH',
      });
      expect(h.prepare.inputs[0]).toMatchObject({
        ...{ definitionVersion: '7', requestId: 'RQ1' },
        origin: ORIGIN,
      });
      const childStep = h.step.inputs.find((i) => i.taskId === child('RQ1'));
      expect(childStep).toMatchObject({
        agentId: 'B-RQ1',
        threadId: 'M-RQ1',
        userText: 'framed task',
        origin: ORIGIN,
      });
      const first = h.collect.inputs.find((i) => i.childTaskId === child('RQ1'));
      expect(first).toMatchObject({ messageId: 'M-RQ1', recipientAgentId: 'B-RQ1' });
      const own = h.statuses.filter((s) => s.startsWith('T:'));
      expect(own).toEqual([
        'T:status:running',
        'T:status:awaiting_delegations',
        'T:status:running',
        'T:status:done',
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'reports a failed child and a rejected call as errors next to the completed child',
    async () => {
      h.prepare.impl = (i) =>
        i.requestId === 'RQ3'
          ? Promise.resolve({ status: 'rejected', error: 'delegation not permitted (BLOCK): x' })
          : byRequest(i);
      const fails: ChildStep = () => Promise.reject(ApplicationFailure.nonRetryable('boom'));
      h.step.impl = coordinator(['RQ1', 'RQ2', 'RQ3'], { RQ2: fails });
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'R' });
      expect(outcomes()).toEqual([
        { childTaskId: child('RQ1'), outcome: 'completed' },
        { childTaskId: child('RQ2'), outcome: 'failed' },
      ]);
      expect(coordinatorResume()?.completed).toEqual([
        {
          type: 'tool_result',
          toolUseId: 'TU-RQ3',
          content: 'delegation not permitted (BLOCK): x',
          isError: true,
        },
        expect.objectContaining({ toolUseId: 'TU-RQ1', isError: false }),
        {
          type: 'tool_result',
          toolUseId: 'TU-RQ2',
          content: `failed:${child('RQ2')}`,
          isError: true,
        },
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'cancels a child still running after the wait limit and reports it timed out',
    async () => {
      h.prepare.impl = byRequest;
      h.step.impl = coordinator(['RQ1', 'RQ2'], { RQ2: hangs });
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'R' });
      expect(outcomes()).toEqual([
        { childTaskId: child('RQ1'), outcome: 'completed' },
        { childTaskId: child('RQ2'), outcome: 'timed_out' },
      ]);
      const late = await h.handleOf(workflowIdFor(child('RQ2'))).describe();
      expect(late.status.name).toBe('CANCELLED');
      // The wait limit is not a cancel of the coordinator: no cancel reason, nothing recorded for
      // it. The child it cancels records its own row as cancelled by its parent (#1476).
      expect(h.cancelled.filter((p) => p.taskId === 'T')).toEqual([]);
      expect(h.cancelled.filter((p) => p.taskId === child('RQ2')).map((p) => p.reason)).toEqual([
        'parent_cancelled',
      ]);
      // Only the child still running at limit minus grace was asked to wrap up (#884 B2b).
      expect(h.wrapUp.inputs).toEqual([
        { userId: 'U', parentTaskId: 'T', childTaskId: child('RQ2') },
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'cancels a delegate of a user-cancelled coordinator and records it as parent_cancelled',
    async () => {
      h.prepare.impl = byRequest;
      h.step.impl = coordinator(['RQ1'], { RQ1: hangs });
      const handle = await h.start();
      await h.statusReached(child('RQ1'), 'awaiting_approval');
      await handle.signal(TASK_CANCEL_SIGNAL, { reason: 'user' });
      await handle.cancel();
      await expect(handle.result()).rejects.toThrow();
      const childHandle = h.handleOf(workflowIdFor(child('RQ1')));
      await expect(childHandle.result()).rejects.toThrow();
      expect((await childHandle.describe()).status.name).toBe('CANCELLED');
      expect(h.collect.inputs).toEqual([]);
      const own = h.cancelled.filter((p) => p.taskId === child('RQ1'));
      expect(own.map((p) => p.reason)).toEqual(['parent_cancelled']);
      expect(h.statuses).not.toContain(`${child('RQ1')}:status:failed`);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'records a delegate of a coordinator cancelled without a reason as cancelled (parent_cancelled) (#1476)',
    async () => {
      h.prepare.impl = byRequest;
      h.step.impl = coordinator(['RQ1'], { RQ1: hangs });
      const handle = await h.start();
      await h.statusReached(child('RQ1'), 'awaiting_approval');
      // As the delegation wait limit does to a delegate that has delegates of its own.
      await handle.cancel();
      await expect(handle.result()).rejects.toThrow();
      const childHandle = h.handleOf(workflowIdFor(child('RQ1')));
      await expect(childHandle.result()).rejects.toThrow();
      expect((await childHandle.describe()).status.name).toBe('CANCELLED');
      // The child was never told why, yet its row ends: it must not stay 'running' (#1476).
      const own = h.cancelled.filter((p) => p.taskId === child('RQ1'));
      expect(own.map((p) => p.reason)).toEqual(['parent_cancelled']);
      // Its own row is closed as cancelled, never routed through the failure path.
      expect(h.statuses).toContain(`${child('RQ1')}:status:cancelled`);
      expect(h.statuses).not.toContain(`${child('RQ1')}:status:failed`);
      // The coordinator itself, a top-level task cancelled without a reason, records nothing.
      expect(h.cancelled.filter((p) => p.taskId === 'T')).toEqual([]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'waits for an ASKed delegation, then retries it under the same request id',
    async () => {
      let asked = false;
      h.prepare.impl = (i) => {
        if (asked) return byRequest(i);
        asked = true;
        return Promise.resolve({ status: 'awaiting_approval', approvalId: 'AP' });
      };
      h.step.impl = coordinator(['RQ1'], {});
      const handle = await h.start();
      await handle.signal('approvalResolved', { approvalId: 'AP', approved: true });
      expect(await handle.result()).toEqual({ replyEventId: 'R' });
      expect(h.prepare.inputs.map((i) => i.requestId)).toEqual(['RQ1', 'RQ1']);
      expect(h.statuses).toContain('T:status:awaiting_approval');
      expect(outcomes()).toEqual([{ childTaskId: child('RQ1'), outcome: 'completed' }]);
    },
    SERVER_TIMEOUT_MS,
  );
});
