import { describe, expect, it } from 'vitest';
import * as contracts from './index.js';
import { brainLessonServedPayloadSchema, taskFeedbackPayloadSchema } from './task-feedback.js';

const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

describe('task feedback contracts', () => {
  const feedback = { taskId: ULID, threadId: ULID, agentId: ULID, verdict: 'up' };

  it('round-trips a task.feedback payload and accepts both verdicts', () => {
    expect(taskFeedbackPayloadSchema.parse(JSON.parse(JSON.stringify(feedback)))).toEqual(feedback);
    expect(taskFeedbackPayloadSchema.safeParse({ ...feedback, verdict: 'down' }).success).toBe(
      true,
    );
  });

  it('rejects a bad verdict, a non-ULID id and a missing field', () => {
    const bad = (over: Record<string, unknown>) =>
      taskFeedbackPayloadSchema.safeParse({ ...feedback, ...over }).success;
    expect(bad({ verdict: 'meh' })).toBe(false);
    expect(bad({ taskId: 'nope' })).toBe(false);
    expect(bad({ agentId: undefined })).toBe(false);
  });
});

describe('brain lesson served contracts', () => {
  const served = {
    taskId: ULID,
    threadId: ULID,
    agentId: ULID,
    lessonId: ULID,
    servedId: ULID,
    stage: 'before_call',
    title: 'Pass --depth 1 to git clone',
    workedCount: 0,
  };

  it('round-trips a brain.lesson_served payload and accepts both stages', () => {
    const parsed = brainLessonServedPayloadSchema.parse(JSON.parse(JSON.stringify(served)));
    expect(parsed).toEqual(served);
    const afterError = { ...served, stage: 'after_error' };
    expect(brainLessonServedPayloadSchema.safeParse(afterError).success).toBe(true);
  });

  it('rejects a bad stage, an oversize title, a bad workedCount and a non-ULID id', () => {
    const bad = (over: Record<string, unknown>) =>
      brainLessonServedPayloadSchema.safeParse({ ...served, ...over }).success;
    expect(bad({ stage: 'at_start' })).toBe(false);
    expect(bad({ title: 't'.repeat(201) })).toBe(false);
    expect(bad({ title: 't'.repeat(200) })).toBe(true);
    expect(bad({ workedCount: -1 })).toBe(false);
    expect(bad({ workedCount: 1.5 })).toBe(false);
    expect(bad({ servedId: 'nope' })).toBe(false);
  });
});

describe('package entry point', () => {
  it('re-exports both payload schemas', () => {
    expect(contracts.taskFeedbackPayloadSchema).toBe(taskFeedbackPayloadSchema);
    expect(contracts.brainLessonServedPayloadSchema).toBe(brainLessonServedPayloadSchema);
  });
});
