import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApplicationFailure } from '@temporalio/workflow';
import { workflowIdFor } from '@magnet/runtime-contracts';
import type {
  PrepareDelegationInput,
  PrepareDelegationResult,
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  RunAgentStepInput,
  SpawnCall,
} from '@magnet/runtime-contracts';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { SUB_AGENT_COLLECT_FAILED_TEXT } from './delegation-wait.js';
import { TASK_CANCEL_SIGNAL } from './task-cancel.js';
import {
  type DelegationHarness,
  startDelegationHarness,
} from './task-workflow-delegation-harness.js';

const ULID_LENGTH = 26;
const STATE = { messages: [], pending: [] };
/** The parent task the harness starts, as endSubAgents must be called for it. */
const PARENT = { userId: 'U', taskId: 'T' };
const RQ1 = '01K9RQ00000000000000000001';
const RQ2 = '01K9RQ00000000000000000002';
/** How long a test waits for a collect that must come before anything else moves. */
const EARLY_COLLECT_TIMEOUT_MS = 20_000;

type Step = (i: RunAgentStepInput) => Promise<unknown>;
const replies: Step = (i) => Promise.resolve({ kind: 'replied', replyEventId: i.taskId });
/** Waits on an approval for a day: longer than the 60-minute delegation wait. */
const hangs: Step = () =>
  Promise.resolve({ kind: 'awaiting_approval', approvalIds: ['NEVER'], state: STATE });
const boom = (): Promise<never> => Promise.reject(ApplicationFailure.nonRetryable('boom'));

const spawnCall = (requestId: string): SpawnCall => ({
  toolUseId: `toolu_${requestId}`,
  requestId,
  input: { name: `worker ${requestId}`, brief: 'do the work', tools: [], skills: [] },
});

describe.skipIf(!temporalEnabled)('taskWorkflow sub-agents', () => {
  let h: DelegationHarness;
  let tag = 0;
  /** The statuses recorded when endSubAgents ran. */
  let statusesAtEnd: string[] = [];
  beforeAll(async () => {
    h = await startDelegationHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    tag += 1;
    statusesAtEnd = [];
    h.statuses.length = 0;
    for (const s of [h.step, h.prepare, h.collect, h.prepareSub, h.collectSub, h.endSub]) {
      s.inputs.length = 0;
    }
    h.prepareSub.impl = started;
    h.collectSub.impl = (i) =>
      Promise.resolve({
        content: `${i.outcome}:${i.subAgentId}:${i.childTaskId}:${i.name}`,
        isError: i.outcome !== 'completed',
      });
    h.endSub.impl = () => {
      statusesAtEnd = [...h.statuses];
      return Promise.resolve();
    };
  });

  /** A ULID-shaped id of this test, derived from the request; unique so REJECT_DUPLICATE never trips. */
  const idOf = (kind: 'SA' | 'CT', rq: string): string =>
    `01K9${kind}${String(tag)}X${rq}`.slice(0, ULID_LENGTH - 1) + rq.slice(-1);
  const subAgent = (rq: string): string => idOf('SA', rq);
  const child = (rq: string): string => idOf('CT', rq);
  const started = (i: PrepareSubAgentInput): Promise<PrepareSubAgentResult> =>
    Promise.resolve({
      status: 'started',
      subAgentId: subAgent(i.requestId),
      childTaskId: child(i.requestId),
      name: `worker ${i.requestId}`,
      childInput: {
        ...{ taskId: child(i.requestId), userId: 'U', ownerAgentId: subAgent(i.requestId) },
        ...{ threadId: child(i.requestId), sourceEventId: i.requestId, mode: 'normal' },
        userText: 'do the work',
      },
    });

  /** The parent's first round is `first`, then `onResume`; children run `children[rq]`. */
  const parent =
    (first: object, children: Record<string, Step> = {}, onResume: Step = replies): Step =>
    (i) => {
      if (i.taskId !== 'T') {
        const rq = Object.keys(children).find((k) => child(k) === i.taskId) ?? '';
        return (children[rq] ?? replies)(i);
      }
      if (i.resume !== undefined) return onResume(i);
      return Promise.resolve({
        ...{ kind: 'delegations', calls: [], messageCalls: [], approvalIds: [], state: STATE },
        ...first,
      });
    };
  const spawns = (...rqs: string[]): object => ({ spawnCalls: rqs.map(spawnCall) });
  const parentResume = () => h.step.inputs.filter((i) => i.taskId === 'T')[1]?.resume;
  const childTasks = (): string[] =>
    [...new Set(h.step.inputs.map((i) => i.taskId).filter((id) => id !== 'T'))].sort();
  const result = (rq: string, outcome = 'completed') => ({
    type: 'tool_result',
    toolUseId: `toolu_${rq}`,
    content: `${outcome}:${subAgent(rq)}:${child(rq)}:worker ${rq}`,
    isError: outcome !== 'completed',
  });

  it(
    'runs two sub-agents, resumes with one result per call and ends them once',
    async () => {
      h.step.impl = parent(spawns(RQ1, RQ2));
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.prepareSub.inputs).toEqual(
        [RQ1, RQ2].map((requestId) => ({
          ...{ ...PARENT, threadId: 'TH', parentAgentId: 'A', definitionVersion: '7' },
          ...{ requestId, input: spawnCall(requestId).input },
        })),
      );
      expect(childTasks()).toEqual([child(RQ1), child(RQ2)].sort());
      const collected = [...h.collectSub.inputs].sort((a, b) =>
        a.childTaskId.localeCompare(b.childTaskId),
      );
      expect(collected).toEqual(
        [RQ1, RQ2].map((rq) => ({
          ...{ ...PARENT, parentAgentId: 'A', outcome: 'completed' },
          ...{ subAgentId: subAgent(rq), childTaskId: child(rq), name: `worker ${rq}` },
        })),
      );
      expect(parentResume()).toEqual({ ...STATE, completed: [result(RQ1), result(RQ2)] });
      expect(h.collect.inputs).toEqual([]);
      expect(h.endSub.inputs).toEqual([PARENT]);
      expect(statusesAtEnd).toContain('T:status:done');
    },
    SERVER_TIMEOUT_MS,
  );

  // Runs before the cancellation test below: after that one the test server no longer skips time.
  it(
    'collects a sub-agent still running at the wait limit as timed out, after its finished sibling',
    async () => {
      /** The parent's status when the first collect ran. */
      let parentAtCollect: string | undefined;
      const collects = h.collectSub.impl;
      h.collectSub.impl = (i) => {
        parentAtCollect ??= h.statuses.filter((s) => s.startsWith('T:')).at(-1);
        return collects(i);
      };
      h.step.impl = parent(spawns(RQ1, RQ2), { [RQ1]: hangs });
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(parentAtCollect).toBe('T:status:awaiting_delegations');
      expect(h.collectSub.inputs.map((i) => [i.childTaskId, i.outcome])).toEqual([
        [child(RQ2), 'completed'],
        [child(RQ1), 'timed_out'],
      ]);
      expect(parentResume()?.completed).toEqual([result(RQ1, 'timed_out'), result(RQ2)]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'ends the sub-agents when the parent fails after one ran',
    async () => {
      h.step.impl = parent(spawns(RQ1), {}, boom);
      await expect((await h.start()).result()).rejects.toThrow();
      expect(h.collectSub.inputs).toHaveLength(1);
      expect(h.statuses).toContain('T:status:failed');
      expect(h.endSub.inputs).toEqual([PARENT]);
      expect(statusesAtEnd).toContain('T:status:failed');
    },
    SERVER_TIMEOUT_MS,
  );

  /** Every message on the error's cause chain (a workflow failure wraps the activity's own). */
  const causeMessages = (error: unknown): string[] => {
    const out: string[] = [];
    for (let e = error; e instanceof Error; e = e.cause) out.push(e.message);
    return out;
  };
  const cleanupDown = (): Promise<never> =>
    Promise.reject(ApplicationFailure.nonRetryable('cleanup down'));

  it(
    'returns the normal result of a task that replied when ending its sub-agents fails',
    async () => {
      h.endSub.impl = cleanupDown;
      h.step.impl = parent(spawns(RQ1));
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.endSub.inputs).toEqual([PARENT]);
      expect(h.statuses).toContain('T:status:done');
      expect(h.statuses).not.toContain('T:status:failed');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'fails a failing task with its own error when ending its sub-agents fails too',
    async () => {
      h.endSub.impl = cleanupDown;
      h.step.impl = parent(spawns(RQ1), {}, boom);
      const error: unknown = await (await h.start()).result().catch((e: unknown) => e);
      expect(h.endSub.inputs).toEqual([PARENT]);
      expect(causeMessages(error)).toContain('boom');
      expect(causeMessages(error)).not.toContain('cleanup down');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'ends the sub-agents when the parent is cancelled while waiting for one',
    async () => {
      h.step.impl = parent(spawns(RQ1), { [RQ1]: hangs });
      const handle = await h.start();
      await h.statusReached(child(RQ1), 'awaiting_approval');
      await handle.cancel();
      await expect(handle.result()).rejects.toThrow();
      expect((await handle.describe()).status.name).toBe('CANCELLED');
      const childHandle = h.handleOf(workflowIdFor(child(RQ1)));
      await expect(childHandle.result()).rejects.toThrow();
      expect((await childHandle.describe()).status.name).toBe('CANCELLED');
      expect(h.collectSub.inputs).toEqual([]);
      expect(h.endSub.inputs).toEqual([PARENT]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'records a parent the user stopped while it awaits delegations as cancelled, then ends its sub-agents',
    async () => {
      h.step.impl = parent(spawns(RQ1), { [RQ1]: hangs });
      const handle = await h.start();
      await h.statusReached(child(RQ1), 'awaiting_approval');
      await handle.signal(TASK_CANCEL_SIGNAL, { reason: 'user' });
      await handle.cancel();
      await expect(handle.result()).rejects.toThrow();
      expect((await handle.describe()).status.name).toBe('CANCELLED');
      expect(h.statuses).toContain('T:status:cancelled');
      expect(h.statuses).not.toContain('T:status:failed');
      expect(h.endSub.inputs).toEqual([PARENT]);
      expect(statusesAtEnd).toContain('T:status:cancelled');
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'ends the sub-agents even when the first prepare fails',
    async () => {
      h.prepareSub.impl = boom;
      h.step.impl = parent(spawns(RQ1, RQ2));
      await expect((await h.start()).result()).rejects.toThrow();
      expect(h.prepareSub.inputs.map((i) => i.requestId)).toEqual([RQ1]);
      expect(childTasks()).toEqual([]);
      expect(h.endSub.inputs).toEqual([PARENT]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'does not end sub-agents for a task that only delegated',
    async () => {
      const delegated = (i: PrepareDelegationInput): Promise<PrepareDelegationResult> =>
        Promise.resolve({
          ...{ status: 'delegated', messageId: 'M-1', recipientAgentId: 'B' },
          childTaskId: child(i.requestId),
          childInput: {
            ...{ taskId: child(i.requestId), userId: 'U', ownerAgentId: 'B', threadId: 'M-1' },
            ...{ sourceEventId: i.requestId, mode: 'normal', userText: 'framed task' },
          },
        });
      h.prepare.impl = delegated;
      h.collect.impl = (i) => Promise.resolve({ content: i.outcome, isError: false });
      const calls = [{ toolUseId: `toolu_${RQ1}`, requestId: RQ1, input: { task: 't' } }];
      h.step.impl = parent({ calls });
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(childTasks()).toEqual([child(RQ1)]);
      expect(h.prepareSub.inputs).toEqual([]);
      expect(h.endSub.inputs).toEqual([]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'reports a rejected spawn as an error result and starts no child for it',
    async () => {
      const error = 'spawn not permitted (BLOCK): x';
      h.prepareSub.impl = (i) =>
        i.requestId === RQ2 ? Promise.resolve({ status: 'rejected', error }) : started(i);
      h.step.impl = parent(spawns(RQ1, RQ2));
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(parentResume()?.completed).toEqual([
        { type: 'tool_result', toolUseId: `toolu_${RQ2}`, content: error, isError: true },
        result(RQ1),
      ]);
      expect(childTasks()).toEqual([child(RQ1)]);
      expect(h.collectSub.inputs.map((i) => i.childTaskId)).toEqual([child(RQ1)]);
      expect(h.endSub.inputs).toEqual([PARENT]);
    },
    SERVER_TIMEOUT_MS,
  );

  /** A child step that stays in its first round until `open` is called. */
  const gate = () => {
    let open: () => void = () => undefined;
    const passed = new Promise<void>((resolve) => (open = resolve));
    const step: Step = (i) => passed.then(() => replies(i));
    return { open: () => open(), step };
  };
  const collected = (): string[] => h.collectSub.inputs.map((i) => i.childTaskId);
  /** Passes once exactly these spawns are collected while the parent has not been resumed. */
  const collectedBeforeResume = async (...rqs: string[]): Promise<void> => {
    await expect.poll(collected, { timeout: EARLY_COLLECT_TIMEOUT_MS }).toEqual(rqs.map(child));
    expect(parentResume()).toBeUndefined();
  };
  const delegated = (i: PrepareDelegationInput): Promise<PrepareDelegationResult> =>
    Promise.resolve({
      ...{ status: 'delegated', messageId: 'M-1', recipientAgentId: 'B' },
      childTaskId: child(i.requestId),
      childInput: {
        ...{ taskId: child(i.requestId), userId: 'U', ownerAgentId: 'B', threadId: 'M-1' },
        ...{ sourceEventId: i.requestId, mode: 'normal', userText: 'framed task' },
      },
    });

  it(
    'collects a finished sub-agent while its sibling still runs and resumes after both',
    async () => {
      const second = gate();
      h.step.impl = parent(spawns(RQ1, RQ2), { [RQ2]: second.step });
      const handle = await h.start();
      await collectedBeforeResume(RQ1).finally(second.open);
      expect(await handle.result()).toEqual({ replyEventId: 'T' });
      expect(collected()).toEqual([child(RQ1), child(RQ2)]);
      expect(parentResume()?.completed).toEqual([result(RQ1), result(RQ2)]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'answers a spawn whose collect fails with the collect-failed error, its sibling unaffected',
    async () => {
      const first = gate();
      const collects = h.collectSub.impl;
      h.collectSub.impl = (i) => (i.childTaskId === child(RQ2) ? boom() : collects(i));
      h.step.impl = parent(spawns(RQ1, RQ2), { [RQ1]: first.step });
      const handle = await h.start();
      await collectedBeforeResume(RQ2).finally(first.open);
      expect(await handle.result()).toEqual({ replyEventId: 'T' });
      const content = SUB_AGENT_COLLECT_FAILED_TEXT;
      expect(parentResume()?.completed).toEqual([
        result(RQ1),
        { type: 'tool_result', toolUseId: `toolu_${RQ2}`, content, isError: true },
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'collects a delegation only after the whole wait in a round that also spawns',
    async () => {
      const slow = gate();
      h.prepare.impl = delegated;
      h.collect.impl = (i) => Promise.resolve({ content: i.outcome, isError: false });
      const calls = [{ toolUseId: `toolu_${RQ1}`, requestId: RQ1, input: { task: 't' } }];
      h.step.impl = parent({ calls, ...spawns(RQ2) }, { [RQ1]: slow.step });
      const handle = await h.start();
      const early = collectedBeforeResume(RQ2).then(() => [...h.collect.inputs]);
      expect(await early.finally(slow.open)).toEqual([]);
      expect(await handle.result()).toEqual({ replyEventId: 'T' });
      expect(h.collect.inputs.map((i) => i.childTaskId)).toEqual([child(RQ1)]);
      expect(collected()).toEqual([child(RQ2)]);
      expect(parentResume()?.completed).toEqual([
        { type: 'tool_result', toolUseId: `toolu_${RQ1}`, content: 'completed', isError: false },
        result(RQ2),
      ]);
    },
    SERVER_TIMEOUT_MS,
  );
});
