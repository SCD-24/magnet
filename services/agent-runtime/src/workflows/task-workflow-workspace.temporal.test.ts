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
const RQ = '01K9RQ00000000000000000001';
const FOLDER_LINE = '\n\nYour own working folder is /home/u/.sub-agents/x.';

type Step = (i: RunAgentStepInput) => Promise<unknown>;
const replies: Step = (i) => Promise.resolve({ kind: 'replied', replyEventId: i.taskId });

describe.skipIf(!temporalEnabled)('taskWorkflow sub-agent folders', () => {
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
    for (const s of stubs) s.inputs.length = 0;
    h.collectSub.impl = (i) =>
      Promise.resolve({ content: `${i.outcome}:${i.subAgentId}`, isError: true });
    h.prepareWorkspace.impl = (i) =>
      Promise.resolve({
        status: 'ready',
        childInput: { ...i.childInput, userText: `${i.childInput.userText}${FOLDER_LINE}` },
      });
  });

  /** A ULID-shaped id of this test; unique so REJECT_DUPLICATE never trips. */
  const idOf = (kind: 'SA' | 'CT'): string =>
    `01K9${kind}${String(tag)}X${RQ}`.slice(0, ULID_LENGTH - 1) + RQ.slice(-1);
  /** The started result prepareSubAgent returns, `workspace: 'pending'` for an isolated spawn. */
  const started =
    (pending: boolean) =>
    (i: PrepareSubAgentInput): Promise<PrepareSubAgentResult> =>
      Promise.resolve({
        ...{ status: 'started', subAgentId: idOf('SA'), childTaskId: idOf('CT'), name: 'w' },
        childInput: {
          ...{ taskId: idOf('CT'), userId: 'U', ownerAgentId: 'A', threadId: i.requestId },
          ...{ sourceEventId: i.requestId, mode: 'normal', userText: 'do the work' },
        },
        ...(pending ? { workspace: 'pending' as const } : {}),
      });
  const parent: Step = (i) => {
    if (i.taskId !== 'T' || i.resume !== undefined) return replies(i);
    return Promise.resolve({
      ...{ kind: 'delegations', calls: [], messageCalls: [], approvalIds: [], state: STATE },
      spawnCalls: [{ toolUseId: 'toolu_1', requestId: RQ, input: { name: 'w', brief: 'b' } }],
    });
  };
  const childSteps = () => h.step.inputs.filter((i) => i.taskId === idOf('CT'));
  const parentResume = () => h.step.inputs.filter((i) => i.taskId === 'T')[1]?.resume;

  it(
    'makes the folder once, then starts the child with the input that names it',
    async () => {
      h.prepareSub.impl = started(true);
      h.step.impl = parent;
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.prepareWorkspace.inputs).toHaveLength(1);
      expect(h.prepareWorkspace.inputs[0]).toMatchObject({
        ...{ userId: 'U', parentAgentId: 'A', subAgentId: idOf('SA'), requestId: RQ },
        childInput: { taskId: idOf('CT'), userText: 'do the work' },
      });
      expect(childSteps()[0]?.userText).toBe(`do the work${FOLDER_LINE}`);
      expect(h.collectSub.inputs.map((i) => i.outcome)).toEqual(['completed']);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'starts no child for a folder that cannot be made, collects it failed and tells the parent',
    async () => {
      h.prepareSub.impl = started(true);
      h.prepareWorkspace.impl = () =>
        Promise.resolve({ status: 'failed', error: 'workspace: the repo is not a git repository' });
      h.step.impl = parent;
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(childSteps()).toEqual([]);
      expect(h.collectSub.inputs).toEqual([
        {
          ...{ userId: 'U', taskId: 'T', parentAgentId: 'A', outcome: 'failed' },
          ...{ subAgentId: idOf('SA'), childTaskId: idOf('CT'), name: 'w' },
        },
      ]);
      expect(parentResume()).toEqual({
        ...STATE,
        completed: [
          {
            type: 'tool_result',
            toolUseId: 'toolu_1',
            content: 'sub-agent w was not started: workspace: the repo is not a git repository',
            isError: true,
          },
        ],
      });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'never calls the folder activity for a spawn without a folder of its own',
    async () => {
      h.prepareSub.impl = started(false);
      h.step.impl = parent;
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.prepareWorkspace.inputs).toEqual([]);
      expect(childSteps()[0]?.userText).toBe('do the work');
    },
    SERVER_TIMEOUT_MS,
  );
});
