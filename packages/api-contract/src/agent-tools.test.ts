import { describe, expect, it } from 'vitest';
import {
  AGENT_TOOLS_GET_FIXTURE,
  AGENT_TOOLS_MAX_ACTIONS,
  AGENT_TOOLS_MAX_TOOLS,
  AGENT_TOOLS_PUT_FIXTURE,
  AGENT_TOOL_ACTIONS_MAX,
  DEFAULT_AGENT_TOOLS,
  FIRST_PARTY_TOOL_SEEDS,
  GetAgentToolsResponse,
  MODEL_CALL_TOOLS_MAX,
  OPT_IN_AGENT_TOOLS,
  PutAgentToolsRequest,
  PutAgentToolsResponse,
  PutToolPermissionsRequest,
  countAgentToolActions,
} from './index.js';

const grant = (tool_id: string, actions = ['a']): object => ({ tool_id, version: 1, actions });
const issuesOf = (r: { error?: { issues: { path: PropertyKey[]; code: string }[] } }) =>
  r.error?.issues.map((i) => [i.path.join('.'), i.code]);

describe('agent tools contract', () => {
  it('accepts the fixtures', () => {
    expect(GetAgentToolsResponse.safeParse(AGENT_TOOLS_GET_FIXTURE).success).toBe(true);
    expect(PutAgentToolsRequest.safeParse(AGENT_TOOLS_PUT_FIXTURE).success).toBe(true);
    const res = {
      agent: { id: 'a', handle: '@h', status: 'active', version: 4 },
      changed: true,
      version: 4,
    };
    expect(PutAgentToolsResponse.safeParse(res).success).toBe(true);
  });

  it('allows an empty allowlist and omitted acknowledge', () => {
    expect(PutAgentToolsRequest.safeParse({ tools: [], expected_version: 1 }).success).toBe(true);
  });

  it('rejects duplicate tool_id', () => {
    const body = { tools: [grant('t'), grant('t')], expected_version: 1 };
    expect(PutAgentToolsRequest.safeParse(body).success).toBe(false);
  });

  it('enforces the tool and action limits', () => {
    const many = Array.from({ length: AGENT_TOOLS_MAX_TOOLS + 1 }, (_, i) => grant(`t${i}`));
    expect(PutAgentToolsRequest.safeParse({ tools: many, expected_version: 1 }).success).toBe(
      false,
    );
    const atMax = many.slice(0, AGENT_TOOLS_MAX_TOOLS);
    expect(PutAgentToolsRequest.safeParse({ tools: atMax, expected_version: 1 }).success).toBe(
      true,
    );
    const acts = Array.from({ length: AGENT_TOOLS_MAX_ACTIONS + 1 }, (_, i) => `a${i}`);
    const body = { tools: [grant('t', acts)], expected_version: 1 };
    expect(PutAgentToolsRequest.safeParse(body).success).toBe(false);
  });

  it('rejects bad versions, empty actions and unknown fields', () => {
    const bad = [
      { tools: [], expected_version: 0 },
      { tools: [{ tool_id: 't', version: 0, actions: ['a'] }], expected_version: 1 },
      { tools: [grant('t', [])], expected_version: 1 },
      { tools: [], expected_version: 1, extra: true },
      { expected_version: 1 },
    ];
    for (const b of bad) expect(PutAgentToolsRequest.safeParse(b).success).toBe(false);
  });

  it('reports every issue after a bad int or an oversized list, as zod 3 did', () => {
    const dup = [{ tool_id: 't', version: 1.5, actions: ['a'] }, grant('t')];
    expect(issuesOf(PutAgentToolsRequest.safeParse({ tools: dup, expected_version: 2.5 }))).toEqual(
      [
        ['tools.0.version', 'invalid_type'],
        ['expected_version', 'invalid_type'],
        ['tools.1.tool_id', 'custom'],
      ],
    );
    const many = Array.from({ length: AGENT_TOOLS_MAX_TOOLS + 1 }, () => grant('t'));
    const manyIssues = issuesOf(
      PutAgentToolsRequest.safeParse({ tools: many, expected_version: 1 }),
    );
    expect(manyIssues?.slice(0, 2)).toEqual([
      ['tools', 'too_big'],
      ['tools.1.tool_id', 'custom'],
    ]);
    const acts = Array.from({ length: AGENT_TOOLS_MAX_ACTIONS + 1 }, () => '');
    expect(
      issuesOf(
        PutAgentToolsRequest.safeParse({ tools: [grant('t', acts)], expected_version: 1 }),
      )?.at(-1),
    ).toEqual(['tools.0.actions', 'too_big']);
  });

  it('reports oversized permission changes alongside bad entries', () => {
    const actions = Array.from({ length: AGENT_TOOLS_MAX_ACTIONS + 1 }, () => ({
      action: 'a',
      level: 'x',
    }));
    const issues = issuesOf(PutToolPermissionsRequest.safeParse({ actions }));
    expect(issues).toContainEqual(['actions', 'too_big']);
    expect(issues).toContainEqual(['actions.0.level', 'invalid_value']);
  });

  it('keeps every default tool within the grant limits', () => {
    expect(DEFAULT_AGENT_TOOLS.length).toBeLessThanOrEqual(AGENT_TOOLS_MAX_TOOLS);
    for (const tool of DEFAULT_AGENT_TOOLS) {
      expect(tool.actions.length, tool.tool_id).toBeLessThanOrEqual(AGENT_TOOLS_MAX_ACTIONS);
    }
  });

  it('counts each distinct tool version action once, as the tool catalog describes them', () => {
    const files = { tool_id: 'files', version: 1, actions: ['read', 'list', 'read'] };
    const mcp = { tool_id: 'mcp_s_search', version: 3, actions: ['call'] };
    const again = { tool_id: 'files', version: 1, actions: ['list', 'write'] };
    expect(countAgentToolActions([])).toBe(0);
    expect(countAgentToolActions([files, mcp, again])).toBe(4);
    expect(countAgentToolActions([files, { ...files, version: 2 }])).toBe(4);
  });

  it('leaves room in one model call for the runtime tools on top of a full agent', () => {
    // send_agent_message, delegate_task and spawn_subagent
    const runtimeTools = 3;
    expect(AGENT_TOOL_ACTIONS_MAX + runtimeTools).toBeLessThanOrEqual(MODEL_CALL_TOOLS_MAX);
    const all = [...DEFAULT_AGENT_TOOLS, ...OPT_IN_AGENT_TOOLS];
    expect(countAgentToolActions(DEFAULT_AGENT_TOOLS)).toBeLessThanOrEqual(AGENT_TOOL_ACTIONS_MAX);
    expect(countAgentToolActions(all)).toBeLessThanOrEqual(AGENT_TOOL_ACTIONS_MAX);
  });

  it('keeps each opt-in grant to a seeded tool that is not a default, over all its seed actions', () => {
    for (const grant of OPT_IN_AGENT_TOOLS) {
      const seed = FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === grant.tool_id);
      expect(seed, grant.tool_id).toBeDefined();
      expect(DEFAULT_AGENT_TOOLS.some((t) => t.tool_id === grant.tool_id)).toBe(false);
      expect(grant.actions).toEqual(Object.keys((seed?.schema['actions'] ?? {}) as object));
      expect(grant.actions.length).toBeLessThanOrEqual(AGENT_TOOLS_MAX_ACTIONS);
    }
  });
});
