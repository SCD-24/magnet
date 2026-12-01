import {
  AGENT_MESSAGE_TOOL_REF,
  DELEGATE_TOOL_REF,
  SPAWN_SUBAGENT_TOOL_REF,
} from '@magnet/runtime-contracts';
import { MODEL_CALL_TOOLS_MAX } from '@magnet/api-contract';
import type { AgentTool, RunAgentStepInput } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { FIRST_PARTY_TOOL_SEEDS } from '../../../../packages/api-contract/src/first-party-tools.js';
import { isSideSafeTool } from './side-tools.js';
import { base, harness, textRes, tool, useRes } from './step-harness.js';

const catalog = (toolId: string, action: string, risk?: string): AgentTool => ({
  ...tool,
  modelName: `${toolId}__${action}`,
  toolRef: `${toolId}@1:${action}`,
  toolId,
  action,
  ...(risk === undefined ? {} : { risk }),
});
const builtin = (ref: string): AgentTool => ({ ...tool, modelName: ref.slice(7), toolRef: ref });

/** Every tool family a step can be offered: each first-party action, the built-ins, connectors. */
const everyTool: AgentTool[] = [
  ...FIRST_PARTY_TOOL_SEEDS.flatMap((s) =>
    Object.entries(s.riskClasses).map(([action, risk]) => catalog(s.id, action, risk)),
  ),
  ...[AGENT_MESSAGE_TOOL_REF, DELEGATE_TOOL_REF, SPAWN_SUBAGENT_TOOL_REF].map(builtin),
  catalog('github', 'list_issues', 'read'),
  catalog('github', 'create_issue', 'write-reversible'),
  catalog('stripe', 'refund', 'spend'),
  catalog('unclassed', 'run'),
  catalog('mcp_notes', 'call', 'read'),
];

/** The reads a side question keeps: decided per action, so a new tool or action starts out excluded. */
const SIDE_SAFE = [
  'web_fetch__fetch',
  'web_search__search',
  'files__read',
  'files__view',
  'files__list',
  'files__grep',
  'files__glob',
  'routines__list',
  'skills__read',
  'secrets__list',
  'rooms__list',
  'rooms__read',
  'plan__show',
  'memory__search',
  'resolve_link__resolve',
  'linkedin_jobs__search',
  'linkedin_jobs__read',
  'work_item__show',
  'work_item__list',
  'github__list_issues',
];

const byName = (name: string): AgentTool => {
  const found = everyTool.find((t) => t.modelName === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
};
const writers = [
  'rooms__post',
  'ask_user__ask',
  'work_item__create',
  'work_item__state',
  'work_item__handoff',
  'plan__review',
  'plan__verify',
  'plan__checks',
  'computer__screenshot',
  'send_agent_message',
  'delegate',
  'spawn_subagent',
].map(byName);
const readers = ['rooms__read', 'memory__search'].map(byName);
const input: RunAgentStepInput = {
  ...base,
  tools: [...writers, ...readers],
  context: { turns: [], memoryItems: [], delegation: { handles: ['peer'] } },
};
const names = writers.map((t) => t.modelName);

describe('side question tools', () => {
  it('keeps only the reads of every tool family', () => {
    expect(everyTool.filter(isSideSafeTool).map((t) => t.modelName)).toEqual(SIDE_SAFE);
  });

  it('offers no tool that writes or acts, and refuses one that is called', async () => {
    const h = harness([useRes(...names), textRes('ok')], []);
    const res = await h.acts.runAgentStep({ ...input, side: true });
    expect(res.kind).toBe('replied');
    const offered = h.requests[0]?.tools.map((t) => t.name);
    expect(offered).toEqual(['rooms__read', 'memory__search']);
    expect(JSON.stringify(h.requests[0]?.messages)).not.toContain('<delegation_targets>');
    expect(h.proposed).toEqual([]);
    const results = h.requests[1]?.messages.at(-1)?.blocks ?? [];
    expect(results).toHaveLength(names.length);
    for (const b of results) expect(b.block).toMatchObject({ value: { isError: true } });
  });

  it('runs when only the tools it drops put the agent over the tool limit', async () => {
    const many = Array.from({ length: MODEL_CALL_TOOLS_MAX }, (_, i) => ({
      ...byName('rooms__post'),
      modelName: `post${i}`,
    }));
    const h = harness([textRes('ok')], []);
    const res = await h.acts.runAgentStep({ ...input, side: true, tools: [...many, ...readers] });
    expect(res.kind).toBe('replied');
    expect(h.requests[0]?.tools).toHaveLength(readers.length);
  });

  it('leaves an ordinary step its tools', async () => {
    const h = harness([textRes('ok')], []);
    await h.acts.runAgentStep(input);
    const offered = h.requests[0]?.tools.map((t) => t.name);
    expect(offered).toEqual([...names, 'rooms__read', 'memory__search']);
  });
});
