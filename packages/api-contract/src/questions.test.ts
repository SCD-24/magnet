import { describe, expect, it } from 'vitest';
import { AnswerQuestionRequest } from './questions.js';

describe('AnswerQuestionRequest', () => {
  const ok = (body: unknown): boolean => AnswerQuestionRequest.safeParse(body).success;

  it('takes one to twenty non-empty option ids and nothing else', () => {
    expect(ok({ optionIds: ['a'] })).toBe(true);
    expect(ok({ optionIds: Array.from({ length: 20 }, (_, i) => `o${i}`) })).toBe(true);
    expect(ok({ optionIds: [] })).toBe(false);
    expect(ok({ optionIds: Array.from({ length: 21 }, (_, i) => `o${i}`) })).toBe(false);
    expect(ok({ optionIds: [''] })).toBe(false);
    expect(ok({ optionIds: ['x'.repeat(65)] })).toBe(false);
    expect(ok({ optionIds: [1] })).toBe(false);
    expect(ok({ optionIds: ['a'], extra: 1 })).toBe(false);
    expect(ok({})).toBe(false);
  });
});
