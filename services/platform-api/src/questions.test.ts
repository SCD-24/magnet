import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type pg from 'pg';
import { ulid } from 'ulid';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchQuestions, handleQuestionAnswer, isQuestionRoute } from './questions.js';

const USER = ulid();
const QUESTION = ulid();
const THREAD = ulid();
const AGENT = ulid();
const NOW = Date.parse('2026-01-01T00:00:00Z');
const LATER = '2026-01-02T00:00:00.000Z';
const EARLIER = '2025-12-31T00:00:00.000Z';
const OPTIONS = [
  { id: 'a', label: 'A' },
  { id: 'b', label: 'B' },
  { id: 'c', label: 'C' },
];

interface Seed {
  events: { type: string; payload: Record<string, unknown> }[];
  agentOwned: boolean;
  room: boolean;
  member: boolean;
  /** rowCount of the answer insert (0: a racing answer won). */
  inserted: number;
}

const asked = (extra: Record<string, unknown> = {}) => ({
  type: 'question.asked',
  payload: {
    ...{ id: QUESTION, threadId: THREAD, agentId: AGENT, question: 'Which?', options: OPTIONS },
    ...{ expiresAt: LATER },
    ...extra,
  },
});

let seed: Seed;
const sql: string[] = [];
const inserts: unknown[][] = [];

function fakePool(): pg.Pool {
  const query = vi.fn((text: string, p: unknown[] = []) => {
    sql.push(text);
    if (text.includes("type IN ('question.asked', 'question.answered', 'question.expired')"))
      return Promise.resolve({ rows: seed.events });
    if (text.includes('FROM registry.agent'))
      return Promise.resolve({ rowCount: +seed.agentOwned });
    if (text.includes('FROM runtime.room_member'))
      return Promise.resolve({ rowCount: +seed.member });
    if (text.includes('FROM runtime.room')) return Promise.resolve({ rowCount: +seed.room });
    if (text.includes('INSERT INTO event_log.event')) {
      inserts.push(p);
      return Promise.resolve({ rowCount: seed.inserted });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  return { connect: () => Promise.resolve({ query, release: vi.fn() }) } as unknown as pg.Pool;
}

/** Run the handler with a JSON body; resolves the status and parsed body. */
async function answer(
  body: unknown,
  path = `/v1/questions/${QUESTION}/answer`,
): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
  const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
  let out: { status: number; body: Record<string, unknown> | undefined } | undefined;
  let status = 0;
  const res = {
    writeHead: (s: number) => void (status = s),
    end: (text?: string) => void (out = { status, body: text ? JSON.parse(text) : undefined }),
  };
  await handleQuestionAnswer(
    { pool: fakePool(), now: () => NOW },
    USER,
    req as unknown as IncomingMessage,
    path,
    res as unknown as ServerResponse,
  );
  return out ?? { status: -1, body: undefined };
}

beforeEach(() => {
  seed = { events: [asked()], agentOwned: true, room: false, member: false, inserted: 1 };
  sql.length = 0;
  inserts.length = 0;
});

describe('question answer route match', () => {
  it('matches only POST /v1/questions/:id/answer', () => {
    expect(isQuestionRoute('POST', `/v1/questions/${QUESTION}/answer`)).toBe(true);
    expect(isQuestionRoute('GET', `/v1/questions/${QUESTION}/answer`)).toBe(false);
    expect(isQuestionRoute('POST', `/v1/questions/${QUESTION}`)).toBe(false);
    expect(isQuestionRoute('POST', `/v1/questions/${QUESTION}/answer/x`)).toBe(false);
    const none = dispatchQuestions(
      { pool: fakePool() },
      USER,
      { method: 'GET' } as never,
      '/x',
      {} as never,
    );
    expect(none).toBeNull();
  });
});

describe('POST /v1/questions/:id/answer', () => {
  it('records one question.answered event and answers 204', async () => {
    const res = await answer({ optionIds: ['b'] });
    expect(res).toEqual({ status: 204, body: undefined });
    expect(sql).toContain('SET LOCAL ROLE platform_api_room_events');
    expect(inserts).toHaveLength(1);
    const [, agentId, taskId, payload, userId] = inserts[0] ?? [];
    expect([agentId, taskId, userId]).toEqual([AGENT, null, USER]);
    expect(JSON.parse(payload as string)).toEqual({
      id: QUESTION,
      threadId: THREAD,
      agentId: AGENT,
      optionIds: ['b'],
    });
    expect(sql[sql.length - 2]).toContain('INSERT INTO event_log.event');
  });

  it('keeps the task id and stores several options of a multiple question in option order', async () => {
    const taskId = ulid();
    seed.events = [asked({ multiple: true, taskId })];
    expect((await answer({ optionIds: ['c', 'a', 'c'] })).status).toBe(204);
    const [, , task, payload] = inserts[0] ?? [];
    expect(task).toBe(taskId);
    expect(JSON.parse(payload as string)).toMatchObject({ taskId, optionIds: ['a', 'c'] });
  });

  it('is 400 for a bad id, a bad body, an unknown option or several for a single choice', async () => {
    expect((await answer({ optionIds: ['a'] }, '/v1/questions/nope/answer')).status).toBe(400);
    for (const bad of [
      {},
      { optionIds: [] },
      { optionIds: ['a'], x: 1 },
      { optionIds: [1] },
      'x',
    ]) {
      expect((await answer(bad)).status).toBe(400);
    }
    const unknown = await answer({ optionIds: ['zzz'] });
    expect(unknown.status).toBe(400);
    expect(unknown.body).toMatchObject({ code: 'invalid_argument' });
    expect((await answer({ optionIds: ['a', 'b'] })).status).toBe(400);
    expect(inserts).toHaveLength(0);
  });

  it('is 404 for an unknown question, an expired one and one with a question.expired event', async () => {
    seed.events = [];
    expect((await answer({ optionIds: ['a'] })).status).toBe(404);
    seed.events = [asked({ expiresAt: EARLIER })];
    expect((await answer({ optionIds: ['a'] })).status).toBe(404);
    seed.events = [asked(), { type: 'question.expired', payload: { id: QUESTION } }];
    expect((await answer({ optionIds: ['a'] })).status).toBe(404);
    expect(inserts).toHaveLength(0);
  });

  it('ignores a malformed question.asked event', async () => {
    seed.events = [asked({ options: [] })];
    expect((await answer({ optionIds: ['a'] })).status).toBe(404);
  });

  it('is 403 when the agent is not the caller’s, or a room does not have the agent as a member', async () => {
    seed.agentOwned = false;
    expect((await answer({ optionIds: ['a'] })).status).toBe(403);
    seed.agentOwned = true;
    seed.room = true;
    expect((await answer({ optionIds: ['a'] })).status).toBe(403);
    seed.member = true;
    expect((await answer({ optionIds: ['a'] })).status).toBe(204);
    expect(inserts).toHaveLength(1);
  });

  it('is idempotent: the same answer again is 204 without a write, another is 409', async () => {
    const answered = { type: 'question.answered', payload: { id: QUESTION, optionIds: ['a'] } };
    seed.events = [asked(), answered];
    expect((await answer({ optionIds: ['a'] })).status).toBe(204);
    const other = await answer({ optionIds: ['b'] });
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ code: 'already_answered', error: 'already_answered' });
    expect(inserts).toHaveLength(0);
  });

  it('answers a repeat after expiry from the stored answer, not 404', async () => {
    const answered = { type: 'question.answered', payload: { id: QUESTION, optionIds: ['a'] } };
    seed.events = [asked({ expiresAt: EARLIER }), answered];
    expect((await answer({ optionIds: ['a'] })).status).toBe(204);
  });

  it('resolves a lost race against the stored answer', async () => {
    seed.inserted = 0;
    // The insert finds the racing answer; the re-read then sees it.
    const reads = [
      [asked()],
      [asked(), { type: 'question.answered', payload: { optionIds: ['b'] } }],
    ];
    const original = seed;
    Object.defineProperty(seed, 'events', {
      get: () => reads.shift() ?? original.events,
      configurable: true,
    });
    expect((await answer({ optionIds: ['b'] })).status).toBe(204);
  });
});
