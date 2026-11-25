import { describe, expect, it } from 'vitest';
import { RenameAgentHandle, UpdateAgentProfile } from './index.js';

const issuesOf = (r: { error?: { issues: { path: PropertyKey[]; code: string }[] } }) =>
  r.error?.issues.map((i) => [i.path.join('.'), i.code]);

describe('UpdateAgentProfile', () => {
  it('needs an integer version of at least 1 and one profile field', () => {
    expect(UpdateAgentProfile.safeParse({ expected_version: 1, title: 't' }).success).toBe(true);
    expect(UpdateAgentProfile.safeParse({ expected_version: 0, title: 't' }).success).toBe(false);
    expect(UpdateAgentProfile.safeParse({ expected_version: 1 }).success).toBe(false);
  });

  it('reports a bad version alongside an empty change, as zod 3 did', () => {
    expect(issuesOf(UpdateAgentProfile.safeParse({ expected_version: 1.5 }))).toEqual([
      ['expected_version', 'invalid_type'],
      ['', 'custom'],
    ]);
  });
});

describe('RenameAgentHandle', () => {
  it('normalizes the handle to the registry form', () => {
    expect(RenameAgentHandle.parse({ handle: 'New-Bot' })).toEqual({ handle: '@new-bot' });
    expect(RenameAgentHandle.parse({ handle: '@new-bot' })).toEqual({ handle: '@new-bot' });
  });

  it('rejects a bad format, a reserved word, extra keys and a missing handle', () => {
    expect(RenameAgentHandle.safeParse({ handle: 'a b' }).success).toBe(false);
    expect(RenameAgentHandle.safeParse({ handle: '@here' }).success).toBe(false);
    expect(RenameAgentHandle.safeParse({ handle: 'new-bot', title: 't' }).success).toBe(false);
    expect(RenameAgentHandle.safeParse({}).success).toBe(false);
  });
});
