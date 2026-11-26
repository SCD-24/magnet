import { QUESTION_MAX_OPTIONS, questionAskedPayloadSchema } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { QUESTION_NOT_AVAILABLE_TEXT, askQuestion, QUESTION_TTL_MAX_MINUTES } from './ask.js';
import type { QuestionScope } from './ask.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const scope: QuestionScope = {
  userId: '01ARZ3NDEKTSV4RRFFQ69G5FA1',
  agentId: '01ARZ3NDEKTSV4RRFFQ69G5FA2',
  taskId: '01ARZ3NDEKTSV4RRFFQ69G5FA3',
  threadId: '01ARZ3NDEKTSV4RRFFQ69G5FA4',
  requestId: ID,
};
const OPTIONS = [
  { id: 'yes', label: 'Yes' },
  { id: 'no', label: 'No' },
];
const NOW = Date.UTC(2026, 0, 1);

/** A pool that fails the test when a refused ask reaches the database. */
const pool = {
  connect: () => Promise.reject(new Error('database must not be reached')),
} as unknown as pg.Pool;

const ask = (input: Record<string, unknown>, over: Partial<QuestionScope> = {}) =>
  askQuestion({ pool, now: () => NOW }, { ...scope, ...over }, input);

describe('askQuestion validation (before any insert)', () => {
  const refusal = async (input: Record<string, unknown>): Promise<string> => {
    const out = await ask(input);
    if (out.ok) throw new Error('expected a refusal');
    return out.text;
  };

  it('refuses a missing or empty question and missing options', async () => {
    expect(await refusal({ options: OPTIONS })).toMatch(/^invalid: question/);
    expect(await refusal({ question: '', options: OPTIONS })).toMatch(/^invalid: question/);
    expect(await refusal({ question: 'Q?' })).toMatch(/^invalid: options/);
    expect(await refusal({ question: 'Q?', options: [] })).toMatch(/^invalid: options/);
  });

  it('refuses too many options, an empty option id and a malformed option', async () => {
    const many = Array.from({ length: QUESTION_MAX_OPTIONS + 1 }, (_, i) => ({
      id: `o${i}`,
      label: 'x',
    }));
    expect(await refusal({ question: 'Q?', options: many })).toMatch(/^invalid: options/);
    expect(await refusal({ question: 'Q?', options: [{ id: '', label: 'x' }] })).toMatch(
      /^invalid: options/,
    );
    expect(await refusal({ question: 'Q?', options: ['yes'] })).toMatch(/^invalid: options/);
  });

  it('refuses over-long text', async () => {
    const long = 'x'.repeat(2001);
    expect(await refusal({ question: long, options: OPTIONS })).toMatch(/^invalid: question/);
    const label = [{ id: 'a', label: 'x'.repeat(201) }];
    expect(await refusal({ question: 'Q?', options: label })).toMatch(/^invalid: options/);
  });

  it('refuses duplicate option ids, a non-boolean multiple and a bad time to live', async () => {
    const twice = [OPTIONS[0], OPTIONS[0]];
    expect(await refusal({ question: 'Q?', options: twice })).toBe(
      'invalid: option ids must be unique',
    );
    expect(await refusal({ question: 'Q?', options: OPTIONS, multiple: 'yes' })).toMatch(
      /^invalid: multiple/,
    );
    for (const ttl_minutes of [0, -1, 1.5, '5', QUESTION_TTL_MAX_MINUTES + 1]) {
      expect(await refusal({ question: 'Q?', options: OPTIONS, ttl_minutes })).toMatch(
        /^invalid: ttl_minutes/,
      );
    }
  });

  it('refuses an id that is not a ULID in the trusted scope', async () => {
    const input = { question: 'Q?', options: OPTIONS };
    for (const bad of ['', 'nope', ID.toLowerCase()]) {
      for (const key of ['userId', 'agentId', 'taskId', 'threadId', 'requestId'] as const) {
        const out = await ask(input, { [key]: bad });
        expect(out).toEqual({ ok: false, text: QUESTION_NOT_AVAILABLE_TEXT });
      }
    }
  });

  it('takes no id from the model input', async () => {
    const out = await ask({
      ...{ question: 'Q?', options: OPTIONS },
      ...{ id: 'x', threadId: 'x', agentId: 'x', taskId: 'x', userId: 'x', user_id: 'x' },
    });
    // Valid input reaches the database (the stub pool refuses): the ids it carried did not matter.
    expect(out).toMatchObject({ ok: false, text: expect.stringContaining('question_failed') });
  });

  it('builds a payload the answer route can parse', () => {
    const parsed = questionAskedPayloadSchema.safeParse({
      ...{ id: ID, threadId: ID, agentId: ID, taskId: ID },
      ...{ question: 'Q?', options: OPTIONS },
      expiresAt: new Date(NOW).toISOString(),
    });
    expect(parsed.success).toBe(true);
  });
});
