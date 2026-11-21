import {
  SPAWN_SUBAGENT_TOOL_INPUT_SCHEMA,
  SPAWN_SUBAGENT_TOOL_NAME,
} from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import type { RuntimeActivityDeps } from './activities.js';
import { applyCeiling } from './sub-agent-context.js';
import { turnSetup } from './turn-setup.js';
import type { DescribedTool, ToolRef } from './tool-describe.js';

const REQ = { userId: 'u', agentId: 'a', threadId: 't' };
const REFS: ToolRef[] = [
  { toolId: 'docs', version: 1, actions: ['read', 'write'] },
  { toolId: 'mail', version: 1, actions: ['send'] },
];

function described(refs: ToolRef[]): DescribedTool[] {
  return refs.flatMap((r) =>
    r.actions.map((action) => ({
      ...{ modelName: `${r.toolId}_${action}`, toolId: r.toolId, version: r.version, action },
      ...{ toolRef: `${r.toolId}@${String(r.version)}`, description: 'd', inputSchemaJson: '{}' },
      ...{ destination: '', credentialHandle: '' },
    })),
  );
}

const deps = (maxDepth: number | undefined) =>
  ({
    pool: {},
    agents: { getAgent: () => Promise.resolve({ handle: 'b' }) },
    tools: {
      describeTools: (r: { refs: ToolRef[] }) => Promise.resolve({ tools: described(r.refs) }),
    },
    ...(maxDepth === undefined
      ? {}
      : { subAgentLimits: { maxConcurrent: 20, maxDepth, maxTotal: 50 } }),
  }) as unknown as RuntimeActivityDeps;

const GATES = { messaging: true, solo: true, delegateTo: ['b'], spawn: true };

const names = async (
  d: RuntimeActivityDeps,
  sub?: Parameters<typeof turnSetup>[4],
  gates: Parameters<typeof turnSetup>[3] = GATES,
  tools: ToolRef[] = REFS,
) => (await turnSetup(d, REQ, { tools }, gates, sub)).offer.tools.map((t) => t.modelName);

describe('turnSetup sub-agent turns', () => {
  const ceiling = {
    ...{ depth: 1, skills: [], reviewer: false },
    ceiling: [{ tool_id: 'docs', actions: ['read'] }],
  };

  it('offers a sub-agent only the granted tools and actions', async () => {
    const got = await names(deps(3), ceiling);
    expect(got).toContain('docs_read');
    expect(got).not.toContain('docs_write');
    expect(got).not.toContain('mail_send');
    expect(got).not.toContain('delegate_task');
    expect(got).not.toContain('send_agent_message');
  });

  it('withholds spawn at max depth and offers it below', async () => {
    expect(await names(deps(1), ceiling)).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(await names(deps(2), ceiling)).toContain(SPAWN_SUBAGENT_TOOL_NAME);
  });

  it('leaves ordinary turns unchanged: all tools, spawn only when limits are configured', async () => {
    const plain = await names(deps(undefined));
    expect(plain).toEqual(expect.arrayContaining(['docs_read', 'docs_write', 'mail_send']));
    expect(plain).toEqual(expect.arrayContaining(['delegate_task', 'send_agent_message']));
    expect(plain).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(await names(deps(2))).toContain(SPAWN_SUBAGENT_TOOL_NAME);
  });

  it('offers a room lead delegate_task, and no spawn_subagent when its spawn gate is off', async () => {
    const roomLead = { messaging: false, solo: false, delegateTo: ['b'], spawn: false };
    const got = await names(deps(2), undefined, roomLead);
    expect(got).toContain('delegate_task');
    expect(got).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(got).not.toContain('send_agent_message');
  });

  it('withholds only spawn_subagent when its spawn gate is off for a task that still messages', async () => {
    // This gate set has messaging on and spawn off: only spawn is withheld.
    const delegatedFromRoom = { messaging: true, solo: true, delegateTo: [], spawn: false };
    const got = await names(deps(2), undefined, delegatedFromRoom);
    expect(got).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(got).toContain('send_agent_message');
    expect(got).toEqual(expect.arrayContaining(['docs_read', 'docs_write', 'mail_send']));
  });
});

describe('turnSetup plan reviews', () => {
  const PLAN: ToolRef = { toolId: 'plan', version: 1, actions: ['read', 'record_review'] };
  const planCeiling = [{ tool_id: 'plan', actions: ['read', 'record_review'] }];
  const sub = (reviewer: boolean) => ({ depth: 1, skills: [], reviewer, ceiling: planCeiling });

  it('never offers a reviewer spawn_subagent, though the gates and depth allow it', async () => {
    expect(await names(deps(3), sub(false), GATES, [PLAN])).toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(await names(deps(3), sub(true), GATES, [PLAN])).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
  });

  it('offers record_review to a reviewer only, never to a lead or an ordinary sub-agent', async () => {
    expect(await names(deps(3), sub(true), GATES, [PLAN])).toEqual(
      expect.arrayContaining(['plan_read', 'plan_record_review']),
    );
    for (const turn of [undefined, sub(false)]) {
      const got = await names(deps(3), turn, GATES, [PLAN]);
      expect(got).toContain('plan_read');
      expect(got).not.toContain('plan_record_review');
    }
  });

  it('drops a lead plan ref that holds only record_review', async () => {
    const only: ToolRef = { ...PLAN, actions: ['record_review'] };
    const got = await names(deps(3), undefined, GATES, [only, ...REFS]);
    expect(got.filter((n) => n.startsWith('plan_'))).toEqual([]);
    expect(got).toContain('docs_read');
  });
});

describe('turnSetup memory retrieval', () => {
  const MEMORY: ToolRef = { toolId: 'memory', version: 1, actions: ['search'] };
  const memoryNames = (retrieval?: boolean) =>
    names(deps(undefined), undefined, { ...GATES, retrieval }, [MEMORY, ...REFS]);

  it('offers the memory tool only when retrieval is enabled, leaving other tools alone', async () => {
    expect(await memoryNames(true)).toContain('memory_search');
    for (const off of [false, undefined]) {
      const got = await memoryNames(off);
      expect(got).not.toContain('memory_search');
      expect(got).toEqual(expect.arrayContaining(['docs_read', 'docs_write', 'mail_send']));
    }
  });
});

describe('applyCeiling', () => {
  it('keeps only shared tools and actions', () => {
    expect(applyCeiling(REFS, [{ tool_id: 'docs', actions: ['read', 'delete'] }])).toEqual([
      { toolId: 'docs', version: 1, actions: ['read'] },
    ]);
  });
});

describe('turnSetup working folders', () => {
  const spawnSchema = async (workspaces?: boolean) => {
    const setup = await turnSetup(deps(2), REQ, { tools: REFS }, { ...GATES, workspaces });
    return setup.offer.tools.find((t) => t.modelName === SPAWN_SUBAGENT_TOOL_NAME)?.inputSchema;
  };

  it('offers repo and isolation only when working folders can be made', async () => {
    const schema = (await spawnSchema(true)) as { properties: Record<string, unknown> };
    expect(schema.properties).toHaveProperty('repo');
    expect(schema.properties).toHaveProperty('isolation');
    for (const off of [false, undefined]) {
      expect(await spawnSchema(off)).toBe(SPAWN_SUBAGENT_TOOL_INPUT_SCHEMA);
    }
  });
});

describe('turnSetup dev role', () => {
  it('maps a described devRole and omits the key when it is empty or absent', async () => {
    const withRole = { devRole: 'open_pr' };
    const d = {
      pool: {},
      agents: { getAgent: () => Promise.resolve({ handle: 'b' }) },
      tools: {
        describeTools: (r: { refs: ToolRef[] }) =>
          Promise.resolve({
            tools: described(r.refs).map((t) => {
              if (t.action === 'read') return { ...t, ...withRole };
              return t.action === 'write' ? { ...t, devRole: '' } : t;
            }),
          }),
      },
    } as unknown as RuntimeActivityDeps;
    const { tools } = (await turnSetup(d, REQ, { tools: REFS }, GATES)).offer;
    const byAction = (a: string) => tools.find((t) => t.action === a);
    expect(byAction('read')?.devRole).toBe('open_pr');
    expect(byAction('write')).not.toHaveProperty('devRole');
    expect(byAction('send')).not.toHaveProperty('devRole');
  });
});
