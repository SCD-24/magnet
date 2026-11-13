import { describe, expect, it } from 'vitest';
import {
  AGENT_DELEGATES_MAX_TARGETS,
  AgentDelegatesResponse,
  PutAgentDelegatesRequest,
} from './index.js';

const issuesOf = (r: { error?: { issues: { path: PropertyKey[]; code: string }[] } }) =>
  r.error?.issues.map((i) => [i.path.join('.'), i.code]);

const ID = '01HZX0000000000000000AGT01';
const ids = (n: number): string[] =>
  Array.from({ length: n }, (_, i) => `01HZX000000000000000000A${String(i).padStart(2, '0')}`);

describe('agent delegates contract', () => {
  it('accepts a response and a request', () => {
    const res = { agent_id: ID, version: 2, can_delegate_to: [{ agent_id: ID, handle: '@a' }] };
    expect(AgentDelegatesResponse.safeParse(res).success).toBe(true);
    const req = { expected_version: 2, can_delegate_to: [ID] };
    expect(PutAgentDelegatesRequest.safeParse(req).success).toBe(true);
  });

  it('allows an empty target list', () => {
    const req = { expected_version: 1, can_delegate_to: [] };
    expect(PutAgentDelegatesRequest.safeParse(req).success).toBe(true);
  });

  it('rejects duplicates, too many, non-ulid ids and unknown keys', () => {
    const base = { expected_version: 1 };
    const bad = [
      { ...base, can_delegate_to: [ID, ID] },
      { ...base, can_delegate_to: ids(AGENT_DELEGATES_MAX_TARGETS + 1) },
      { ...base, can_delegate_to: ['nope'] },
      { ...base, can_delegate_to: [], extra: 1 },
    ];
    for (const b of bad) expect(PutAgentDelegatesRequest.safeParse(b).success).toBe(false);
    expect(PutAgentDelegatesRequest.safeParse({ ...base, can_delegate_to: ids(8) }).success).toBe(
      true,
    );
  });

  it('reports an oversized list alongside bad and duplicate ids, as zod 3 did', () => {
    const can_delegate_to = [...ids(AGENT_DELEGATES_MAX_TARGETS), ID, 'nope', ID];
    const issues = issuesOf(
      PutAgentDelegatesRequest.safeParse({ expected_version: 1.5, can_delegate_to }),
    );
    expect(issues).toEqual(
      expect.arrayContaining([
        ['expected_version', 'invalid_type'],
        [`can_delegate_to.${AGENT_DELEGATES_MAX_TARGETS + 1}`, 'invalid_format'],
        ['can_delegate_to', 'too_big'],
        ['can_delegate_to', 'custom'],
      ]),
    );
    expect(issues).toHaveLength(4);
  });
});
