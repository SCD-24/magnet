import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  RunAgentStepInput,
} from '@magnet/runtime-contracts';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import {
  type DelegationHarness,
  startDelegationHarness,
} from './task-workflow-delegation-harness.js';

const ULID_LENGTH = 26;
const STATE = { messages: [], pending: [] };
const RQ = ['01K9RQ00000000000000000001', '01K9RQ00000000000000000002'];
const KEPT = 'Not merged: the branches could not be merged now; they are kept.';

type Step = (i: RunAgentStepInput) => Promise<unknown>;
const replies: Step = (i) => Promise.resolve({ kind: 'replied', replyEventId: i.taskId });

describe.skipIf(!temporalEnabled)('taskWorkflow sub-agent merge', () => {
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
    const stubs = [h.step, h.prepareSub, h.collectSub, h.endSub, h.prepareWorkspace];
    for (const s of [...stubs, h.mergeWorkspaces]) s.inputs.length = 0;
    h.collectSub.impl = (i) =>
      Promise.resolve({ content: `answer:${i.subAgentId}`, isError: false });
    h.prepareWorkspace.impl = (i) => Promise.resolve({ status: 'ready', childInput: i.childInput });
    h.mergeWorkspaces.impl = () => Promise.resolve({ notes: [], extra: '' });
  });

  /** A ULID-shaped id of this test and spawn; unique so REJECT_DUPLICATE never trips. */
  const idOf = (kind: 'SA' | 'CT', rq: string): string =>
    `01K9${kind}${String(tag)}X${rq}`.slice(0, ULID_LENGTH - 1) + rq.slice(-1);
  /** The started result prepareSubAgent returns, `workspace: 'pending'` for an isolated spawn. */
  const started =
    (pending: boolean) =>
    (i: PrepareSubAgentInput): Promise<PrepareSubAgentResult> =>
      Promise.resolve({
        ...{ status: 'started', subAgentId: idOf('SA', i.requestId) },
        ...{ childTaskId: idOf('CT', i.requestId), name: 'w' },
        childInput: {
          ...{ taskId: idOf('CT', i.requestId), userId: 'U', ownerAgentId: 'A' },
          ...{ threadId: i.requestId, sourceEventId: i.requestId, mode: 'normal', userText: 'do' },
        },
        ...(pending ? { workspace: 'pending' as const } : {}),
      });
  const parent: Step = (i) => {
    if (i.taskId !== 'T' || i.resume !== undefined) return replies(i);
    return Promise.resolve({
      ...{ kind: 'delegations', calls: [], messageCalls: [], approvalIds: [], state: STATE },
      spawnCalls: RQ.map((requestId, n) => ({
        ...{ toolUseId: `toolu_${String(n + 1)}`, requestId },
        input: { name: 'w', brief: 'b' },
      })),
    });
  };
  const resumed = () =>
    (h.step.inputs.filter((i) => i.taskId === 'T')[1]?.resume as { completed?: unknown[] })
      ?.completed;

  it(
    'merges once after both spawns were collected and ends each result with its line',
    async () => {
      let collectedAtMerge = -1;
      h.prepareSub.impl = started(true);
      h.mergeWorkspaces.impl = (i) => {
        collectedAtMerge = h.collectSub.inputs.length;
        const notes = i.subAgentIds.map((subAgentId) => ({
          subAgentId,
          note: `line:${subAgentId}`,
        }));
        return Promise.resolve({ notes, extra: 'earlier' });
      };
      h.step.impl = parent;
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      const [sa1, sa2] = RQ.map((rq) => idOf('SA', rq));
      expect(h.mergeWorkspaces.inputs).toEqual([
        {
          ...{ userId: 'U', taskId: 'T', parentAgentId: 'A' },
          ...{ subAgentIds: [sa1, sa2], requestId: RQ[0] },
        },
      ]);
      expect(collectedAtMerge).toBe(2);
      expect(resumed()).toEqual([
        {
          ...{ type: 'tool_result', toolUseId: 'toolu_1', isError: false },
          content: `answer:${sa1 ?? ''}\n\nline:${sa1 ?? ''}`,
        },
        {
          ...{ type: 'tool_result', toolUseId: 'toolu_2', isError: false },
          content: `answer:${sa2 ?? ''}\n\nline:${sa2 ?? ''}\n\nearlier`,
        },
      ]);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'never calls the merge for a round without a folder',
    async () => {
      h.prepareSub.impl = started(false);
      h.step.impl = parent;
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.mergeWorkspaces.inputs).toEqual([]);
      expect(resumed()).toHaveLength(2);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'resumes the parent with the kept line when the merge activity fails',
    async () => {
      h.prepareSub.impl = started(true);
      h.mergeWorkspaces.impl = () => Promise.reject(new Error('vm gone'));
      h.step.impl = parent;
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.mergeWorkspaces.inputs).toHaveLength(2);
      const contents = (resumed() as { content: string }[]).map((b) => b.content);
      expect(contents).toEqual(RQ.map((rq) => `answer:${idOf('SA', rq)}\n\n${KEPT}`));
    },
    SERVER_TIMEOUT_MS,
  );
});
