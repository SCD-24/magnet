import { describe, expect, it } from 'vitest';
import {
  AgentThread,
  ForkThread,
  ForkThreadResponse,
  PatchThread,
  ThreadContextUsage,
  ThreadDecisions,
  ThreadState,
} from './index.js';

const AT = '2026-01-01T00:00:00Z';

describe('AgentThread', () => {
  const item = { thread_id: 't', last_event_id: 'e', last_activity_at: AT };

  it('keeps title, preview and archived, and still parses an item without them', () => {
    const full = { ...item, title: 'Trip', preview: '', archived: true };
    expect(AgentThread.parse(full)).toEqual(full);
    expect(AgentThread.parse(item)).toEqual(item);
    expect(AgentThread.safeParse({ ...item, archived: 'no' }).success).toBe(false);
  });
});

describe('ThreadState', () => {
  const empty = {
    thread_id: 't',
    agent_id: null,
    title: null,
    archived_at: null,
    goal: null,
    parent_thread_id: null,
    parent_cutoff_at: null,
    version: 0,
  };

  it('parses the no-row defaults and rejects a missing field or negative version', () => {
    expect(ThreadState.parse(empty)).toEqual(empty);
    expect(ThreadState.safeParse({ ...empty, goal: undefined }).success).toBe(false);
    expect(ThreadState.safeParse({ ...empty, version: -1 }).success).toBe(false);
  });
});

describe('PatchThread', () => {
  it.each([
    ['a title at the limit', { title: 'x'.repeat(120) }],
    ['archiving', { archived: true }],
    ['a goal at the limit', { goal: 'x'.repeat(2000) }],
    ['clearing the goal', { goal: null }],
  ])('accepts %s', (_name, patch) => {
    const body = { ...patch, expected_version: 0 };
    expect(PatchThread.parse(body)).toEqual(body);
  });

  it.each([
    ['a long title', { title: 'x'.repeat(121) }],
    ['a null title', { title: null }],
    ['a long goal', { goal: 'x'.repeat(2001) }],
    ['an empty goal', { goal: '' }],
    ['a missing version', { expected_version: undefined }],
    ['a fractional version', { expected_version: 1.5 }],
    ['a version past int4', { expected_version: 2_147_483_648 }],
    ['a NUL in the title', { title: 'a\u0000b' }],
    ['a NUL in the goal', { goal: 'a\u0000b' }],
    ['an unknown key', { summary: 'x' }],
  ])('rejects %s', (_name, patch) => {
    expect(PatchThread.safeParse({ expected_version: 1, ...patch }).success).toBe(false);
  });
});

describe('ForkThread', () => {
  it('needs both ids and returns the new thread id', () => {
    const body = { agentId: 'a', atMessageId: 'm' };
    expect(ForkThread.parse(body)).toEqual(body);
    expect(ForkThread.safeParse({ agentId: 'a' }).success).toBe(false);
    expect(ForkThreadResponse.parse({ threadId: 't' })).toEqual({ threadId: 't' });
  });
});

describe('ThreadContextUsage', () => {
  const usage = { inputTokens: 0, contextWindow: 200000, model: null, at: null, estimated: true };

  it('parses a thread with and without a model call', () => {
    expect(ThreadContextUsage.parse(usage)).toEqual(usage);
    const called = { ...usage, inputTokens: 5, model: 'm', at: AT, estimated: false };
    expect(ThreadContextUsage.parse(called)).toEqual(called);
  });

  it('rejects a zero window or negative tokens', () => {
    expect(ThreadContextUsage.safeParse({ ...usage, contextWindow: 0 }).success).toBe(false);
    expect(ThreadContextUsage.safeParse({ ...usage, inputTokens: -1 }).success).toBe(false);
  });
});

describe('ThreadDecisions', () => {
  const row = {
    id: 'd1',
    text: 'we use Postgres',
    source: 'agent',
    agentId: 'a1',
    createdAt: AT,
    tainted: true,
  };

  it('parses a list, an empty list and a user record without an agent', () => {
    expect(ThreadDecisions.parse({ decisions: [row] })).toEqual({ decisions: [row] });
    expect(ThreadDecisions.parse({ decisions: [] })).toEqual({ decisions: [] });
    const user = { ...row, source: 'user', agentId: null, tainted: false };
    expect(ThreadDecisions.parse({ decisions: [user] }).decisions).toEqual([user]);
  });

  it('rejects an unknown source, an empty text, a raw label array or more than 50 rows', () => {
    const bad = (r: object): boolean => ThreadDecisions.safeParse({ decisions: [r] }).success;
    expect(bad({ ...row, source: 'system' })).toBe(false);
    expect(bad({ ...row, text: '' })).toBe(false);
    expect(bad({ ...row, tainted: ['web'] })).toBe(false);
    const many = Array.from({ length: 51 }, () => row);
    expect(ThreadDecisions.safeParse({ decisions: many }).success).toBe(false);
  });
});
