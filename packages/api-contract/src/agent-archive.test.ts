import { describe, expect, it } from 'vitest';
import {
  ArchiveAgentConflictBody,
  ArchiveAgentQuery,
  ArchiveDefaultAgentBody,
  IncludeArchivedQuery,
  NotArchivedBody,
} from './index.js';

const AGENT = {
  id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  handle: 'h',
  status: 'active',
  title: 't',
  description: '',
  instructions: 'i',
  modelClass: 'triage',
  version: 3,
  model_provider: null,
  model_id: null,
};

describe('ArchiveAgentQuery', () => {
  it('parses expected_version to a number', () => {
    expect(ArchiveAgentQuery.parse({ expected_version: '3' })).toEqual({ expected_version: 3 });
    expect(ArchiveAgentQuery.parse({ expected_version: '2147483647' }).expected_version).toBe(
      2_147_483_647,
    );
  });

  it('rejects missing, zero, negative, fractional, huge and unknown values', () => {
    for (const bad of [{}, { expected_version: '0' }, { expected_version: '-1' }]) {
      expect(ArchiveAgentQuery.safeParse(bad).success).toBe(false);
    }
    for (const v of ['1.5', 'abc', '', '2147483648', '01', '99999999999']) {
      expect(ArchiveAgentQuery.safeParse({ expected_version: v }).success).toBe(false);
    }
    expect(ArchiveAgentQuery.safeParse({ expected_version: '1', extra: 'x' }).success).toBe(false);
  });
});

describe('IncludeArchivedQuery', () => {
  it('accepts true and false only', () => {
    expect(IncludeArchivedQuery.parse('true')).toBe(true);
    expect(IncludeArchivedQuery.parse('false')).toBe(false);
    expect(IncludeArchivedQuery.safeParse('1').success).toBe(false);
    expect(IncludeArchivedQuery.safeParse('').success).toBe(false);
  });
});

describe('error bodies', () => {
  it('the conflict body carries the current agent', () => {
    const body = { code: 'version_conflict', message: 'stale', agent: AGENT };
    expect(ArchiveAgentConflictBody.safeParse(body).success).toBe(true);
    expect(ArchiveAgentConflictBody.safeParse({ ...body, code: 'other' }).success).toBe(false);
    expect(ArchiveAgentConflictBody.safeParse({ code: body.code, message: 'x' }).success).toBe(
      false,
    );
  });

  it('the default-agent body is strict', () => {
    const body = { code: 'default_agent', message: 'default agent cannot be archived' };
    expect(ArchiveDefaultAgentBody.safeParse(body).success).toBe(true);
    expect(ArchiveDefaultAgentBody.safeParse({ ...body, extra: 1 }).success).toBe(false);
  });

  it('the not-archived body is strict', () => {
    const body = { code: 'not_archived', message: 'archive it first' };
    expect(NotArchivedBody.safeParse(body).success).toBe(true);
    expect(NotArchivedBody.safeParse({ ...body, extra: 1 }).success).toBe(false);
    expect(NotArchivedBody.safeParse({ ...body, code: 'other' }).success).toBe(false);
  });
});
