import { describe, expect, it } from 'vitest';
import {
  AGENT_MEMORY_MAX_CONTENT_CHARS,
  AgentMemory,
  AgentMemoryConflictBody,
  AgentMemoryLimitBody,
  AgentMemoryUnavailableBody,
  CreateAgentMemory,
  ListAgentMemoriesResponse,
  PatchAgentMemory,
} from './agent-memory.js';

const issuesOf = (r: { error?: { issues: { path: PropertyKey[]; code: string }[] } }) =>
  r.error?.issues.map((i) => [i.path.join('.'), i.code]);

const item = {
  id: '01HZX0000000000000000000AA',
  kind: 'fact',
  content: '<b>likes</b> "tea" & <script>x</script>',
  trust: 'trusted',
  source: 'user',
  version: 1,
  created_at: '2025-01-01T00:00:00.000Z',
  updated_at: '2025-01-01T00:00:00.000Z',
};

describe('AgentMemory', () => {
  it('accepts trusted and untrusted items', () => {
    expect(AgentMemory.safeParse(item).success).toBe(true);
    expect(AgentMemory.safeParse({ ...item, trust: 'untrusted', source: 'agent' }).success).toBe(
      true,
    );
  });

  it('rejects an unknown trust or kind and a zero version', () => {
    expect(AgentMemory.safeParse({ ...item, trust: 'other' }).success).toBe(false);
    expect(AgentMemory.safeParse({ ...item, kind: 'secret' }).success).toBe(false);
    expect(AgentMemory.safeParse({ ...item, version: 0 }).success).toBe(false);
  });
});

describe('ListAgentMemoriesResponse', () => {
  it('accepts a page with or without a token', () => {
    expect(ListAgentMemoriesResponse.safeParse({ items: [item] }).success).toBe(true);
    const withToken = { items: [item], nextPageToken: 'abc' };
    expect(ListAgentMemoriesResponse.safeParse(withToken).success).toBe(true);
    expect(ListAgentMemoriesResponse.safeParse({ items: [], nextPageToken: '' }).success).toBe(
      false,
    );
  });
});

describe('CreateAgentMemory', () => {
  it('keeps markup content as written', () => {
    const parsed = CreateAgentMemory.parse({ kind: 'fact', content: item.content });
    expect(parsed.content).toBe(item.content);
  });

  it('rejects blank, oversized and NUL content, bad kinds and extra keys', () => {
    const ok = { kind: 'fact', content: 'x' };
    expect(CreateAgentMemory.safeParse(ok).success).toBe(true);
    for (const bad of ['', '   ', 'x'.repeat(AGENT_MEMORY_MAX_CONTENT_CHARS + 1), 'a\u0000b']) {
      expect(CreateAgentMemory.safeParse({ ...ok, content: bad }).success).toBe(false);
    }
    expect(CreateAgentMemory.safeParse({ ...ok, kind: 'nope' }).success).toBe(false);
    expect(CreateAgentMemory.safeParse({ ...ok, trust: 'trusted' }).success).toBe(false);
    expect(
      CreateAgentMemory.safeParse({
        kind: 'fact',
        content: 'x'.repeat(AGENT_MEMORY_MAX_CONTENT_CHARS),
      }).success,
    ).toBe(true);
  });
});

describe('PatchAgentMemory', () => {
  it('needs a version and at least one change', () => {
    expect(PatchAgentMemory.safeParse({ expected_version: 1, content: 'y' }).success).toBe(true);
    expect(PatchAgentMemory.safeParse({ expected_version: 1, kind: 'goal' }).success).toBe(true);
    expect(PatchAgentMemory.safeParse({ expected_version: 1 }).success).toBe(false);
    expect(PatchAgentMemory.safeParse({ content: 'y' }).success).toBe(false);
    expect(PatchAgentMemory.safeParse({ expected_version: 0, content: 'y' }).success).toBe(false);
    expect(PatchAgentMemory.safeParse({ expected_version: 1, content: ' ' }).success).toBe(false);
    expect(PatchAgentMemory.safeParse({ expected_version: 1, content: 'y', id: 'z' }).success).toBe(
      false,
    );
  });

  it('reports a bad version alongside an empty change, as zod 3 did', () => {
    expect(issuesOf(PatchAgentMemory.safeParse({ expected_version: 1.5 }))).toEqual([
      ['expected_version', 'invalid_type'],
      ['', 'custom'],
    ]);
  });
});

describe('error bodies', () => {
  it('carry the current item on a version conflict', () => {
    const body = { code: 'version_conflict', message: 'm', memory: item };
    expect(AgentMemoryConflictBody.safeParse(body).success).toBe(true);
    expect(
      AgentMemoryConflictBody.safeParse({ code: 'version_conflict', message: 'm' }).success,
    ).toBe(false);
  });

  it('names the limit and unavailable codes', () => {
    expect(
      AgentMemoryLimitBody.safeParse({ code: 'memory_limit_reached', message: 'm' }).success,
    ).toBe(true);
    const down = { code: 'memory_unavailable', message: 'm' };
    expect(AgentMemoryUnavailableBody.safeParse(down).success).toBe(true);
  });
});
