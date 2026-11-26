import { describe, expect, it } from 'vitest';
import { EVENT_TYPES, INTERNAL_EVENT_TYPES } from './index.js';
import {
  QUESTION_ANSWERED_SIGNAL,
  QUESTION_MAX_OPTIONS,
  questionAnsweredPayloadSchema,
  questionAnsweredSignalSchema,
  questionAskedPayloadSchema,
  questionExpiredPayloadSchema,
} from './question-events.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const asked = {
  id: ID,
  threadId: THREAD,
  agentId: AGENT,
  question: 'Deploy now?',
  options: [{ id: 'yes', label: 'Yes' }],
  expiresAt: '2026-01-01T00:00:00Z',
};

describe('question event types', () => {
  it('registers question.asked, question.answered and question.expired as internal types', () => {
    expect(EVENT_TYPES.questionAsked).toBe('question.asked');
    expect(EVENT_TYPES.questionAnswered).toBe('question.answered');
    expect(EVENT_TYPES.questionExpired).toBe('question.expired');
    for (const type of ['question.asked', 'question.answered', 'question.expired']) {
      expect(INTERNAL_EVENT_TYPES.has(type)).toBe(true);
    }
  });
});

describe('question event payloads', () => {
  it('accepts a question with optional task, multiple and option description', () => {
    expect(questionAskedPayloadSchema.safeParse(asked).success).toBe(true);
    const full = { ...asked, taskId: ID, multiple: true };
    full.options = [{ id: 'yes', label: 'Yes', description: 'now' }] as never;
    expect(questionAskedPayloadSchema.safeParse(full).success).toBe(true);
  });

  it('refuses a question with no usable shape', () => {
    const bad = (over: object): boolean =>
      questionAskedPayloadSchema.safeParse({ ...asked, ...over }).success;
    expect(bad({ options: [] })).toBe(false);
    expect(bad({ options: [{ id: '', label: 'x' }] })).toBe(false);
    expect(
      bad({
        options: Array.from({ length: QUESTION_MAX_OPTIONS + 1 }, (_, i) => ({
          id: `${i}`,
          label: 'x',
        })),
      }),
    ).toBe(false);
    expect(bad({ threadId: 'nope' })).toBe(false);
    expect(bad({ expiresAt: 'soon' })).toBe(false);
    expect(bad({ question: '' })).toBe(false);
  });

  it('checks the answered and expired payloads', () => {
    const base = { id: ID, threadId: THREAD, agentId: AGENT };
    expect(questionAnsweredPayloadSchema.safeParse({ ...base, optionIds: ['a'] }).success).toBe(
      true,
    );
    expect(questionAnsweredPayloadSchema.safeParse({ ...base, optionIds: [] }).success).toBe(false);
    expect(questionExpiredPayloadSchema.safeParse({ id: ID, threadId: THREAD }).success).toBe(true);
    expect(questionExpiredPayloadSchema.safeParse({ id: ID }).success).toBe(false);
  });
});

describe('questionAnswered signal', () => {
  it('is named questionAnswered and carries the question and chosen option ids', () => {
    expect(QUESTION_ANSWERED_SIGNAL).toBe('questionAnswered');
    expect(
      questionAnsweredSignalSchema.safeParse({ questionId: ID, optionIds: ['yes'] }).success,
    ).toBe(true);
  });

  it('refuses a signal with no usable shape', () => {
    const bad = (s: object): boolean => questionAnsweredSignalSchema.safeParse(s).success;
    expect(bad({ questionId: ID })).toBe(false);
    expect(bad({ questionId: ID, optionIds: [] })).toBe(false);
    expect(bad({ questionId: 'nope', optionIds: ['a'] })).toBe(false);
    expect(bad({ questionId: ID, optionIds: [''] })).toBe(false);
  });
});
