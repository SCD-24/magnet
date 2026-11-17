import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type {
  PrepareSubAgentInput,
  PrepareSubAgentResult,
  RunAgentStepInput,
  SpawnCall,
} from '@magnet/runtime-contracts';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import {
  type DelegationHarness,
  startDelegationHarness,
} from './task-workflow-delegation-harness.js';

const STATE = { messages: [], pending: [] };
/** The review ids of the two tests: each is its spawn's request id, as the plan executor sets it. */
const REVIEW_1 = '01K9RV00000000000000000001';
const REVIEW_2 = '01K9RV00000000000000000002';
const NOT_WAITING = 'review: this review is not waiting to start';

/** The spawn call the worker's plan executor returns for an accepted review request. */
const reviewSpawn = (reviewId: string): SpawnCall => ({
  ...{ toolUseId: `toolu_${reviewId}`, requestId: reviewId, input: {} },
  review: { reviewId },
});
/** The ids of the reviewer started for a review; unique so REJECT_DUPLICATE never trips. */
const subAgent = (reviewId: string): string => `01K9SA${reviewId.slice(-20)}`;
const child = (reviewId: string): string => `01K9CT${reviewId.slice(-20)}`;

describe.skipIf(!temporalEnabled)('taskWorkflow plan review', () => {
  let h: DelegationHarness;
  beforeAll(async () => {
    h = await startDelegationHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    h.statuses.length = 0;
    for (const s of [h.step, h.prepareSub, h.collectSub, h.endSub]) s.inputs.length = 0;
    h.collectSub.impl = (i) =>
      Promise.resolve({ content: `${i.outcome}:${i.childTaskId}:${i.name}`, isError: false });
  });

  const started = (i: PrepareSubAgentInput): Promise<PrepareSubAgentResult> =>
    Promise.resolve({
      ...{ status: 'started', subAgentId: subAgent(i.requestId), name: 'reviewer' },
      childTaskId: child(i.requestId),
      childInput: {
        ...{ taskId: child(i.requestId), userId: 'U', ownerAgentId: 'A' },
        ...{ threadId: i.requestId, sourceEventId: i.requestId, mode: 'normal' },
        userText: 'the header',
      },
    });
  /** The lead asks for the review in its first round and replies once resumed; a child replies. */
  const lead =
    (reviewId: string) =>
    (i: RunAgentStepInput): Promise<unknown> => {
      if (i.taskId !== 'T' || i.resume !== undefined) {
        return Promise.resolve({ kind: 'replied', replyEventId: i.taskId });
      }
      return Promise.resolve({
        ...{ kind: 'delegations', calls: [], messageCalls: [], approvalIds: [], state: STATE },
        spawnCalls: [reviewSpawn(reviewId)],
      });
    };
  const leadResume = () => h.step.inputs.filter((i) => i.taskId === 'T')[1]?.resume;

  it(
    'hands the review to prepareSubAgent and resumes with the reviewer answer as the tool result',
    async () => {
      h.prepareSub.impl = started;
      h.step.impl = lead(REVIEW_1);
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.prepareSub.inputs).toEqual([
        {
          ...{ userId: 'U', taskId: 'T', threadId: 'TH', parentAgentId: 'A' },
          ...{ definitionVersion: '7', requestId: REVIEW_1, input: {} },
          review: { reviewId: REVIEW_1 },
        },
      ]);
      expect(h.step.inputs.map((i) => i.taskId)).toContain(child(REVIEW_1));
      expect(leadResume()).toEqual({
        ...STATE,
        completed: [
          {
            ...{ type: 'tool_result', toolUseId: `toolu_${REVIEW_1}`, isError: false },
            content: `completed:${child(REVIEW_1)}:reviewer`,
          },
        ],
      });
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'resumes with the error text of a rejected review and starts no reviewer',
    async () => {
      h.prepareSub.impl = () => Promise.resolve({ status: 'rejected', error: NOT_WAITING });
      h.step.impl = lead(REVIEW_2);
      expect(await (await h.start()).result()).toEqual({ replyEventId: 'T' });
      expect(h.prepareSub.inputs.map((i) => i.review)).toEqual([{ reviewId: REVIEW_2 }]);
      expect(leadResume()?.completed).toEqual([
        {
          ...{ type: 'tool_result', toolUseId: `toolu_${REVIEW_2}`, isError: true },
          content: NOT_WAITING,
        },
      ]);
      expect(h.step.inputs.map((i) => i.taskId)).toEqual(['T', 'T']);
      expect(h.collectSub.inputs).toEqual([]);
    },
    SERVER_TIMEOUT_MS,
  );
});
