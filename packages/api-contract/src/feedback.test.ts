import { describe, expect, it } from 'vitest';
import { CreateFeedback, FeedbackReport } from './index.js';

const body = { kind: 'bug', text: 'broken' };

describe('CreateFeedback', () => {
  it('accepts a minimal and a full body, trimming the text', () => {
    expect(CreateFeedback.parse(body)).toEqual(body);
    const full = {
      ...body,
      threadId: 't',
      agentId: 'a',
      client: { userAgent: 'ua', path: '/chat', appVersion: '1' },
    };
    expect(CreateFeedback.parse({ ...full, text: ' broken ' })).toEqual(full);
    expect(CreateFeedback.safeParse({ ...body, text: 'x'.repeat(5000) }).success).toBe(true);
  });

  it.each([
    ['unknown kind', { kind: 'praise' }],
    ['blank text', { text: '  ' }],
    ['text over 5000 characters', { text: 'x'.repeat(5001) }],
    ['empty thread id', { threadId: '' }],
    ['unknown key', { extra: 1 }],
    ['unknown client key', { client: { token: 'x' } }],
  ])('rejects %s', (_name, patch) => {
    expect(CreateFeedback.safeParse({ ...body, ...patch }).success).toBe(false);
  });
});

describe('FeedbackReport', () => {
  const report = {
    ...body,
    id: 'r',
    user_id: 'u',
    thread_id: null,
    agent_id: null,
    client: null,
    created_at: '2026-01-01T00:00:00Z',
  };

  it('parses a list item and rejects one without an author or with a bad time', () => {
    expect(FeedbackReport.parse(report)).toEqual(report);
    expect(FeedbackReport.safeParse({ ...report, user_id: undefined }).success).toBe(false);
    expect(FeedbackReport.safeParse({ ...report, created_at: 'today' }).success).toBe(false);
  });
});
