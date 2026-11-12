import { SPAWN_SUBAGENT_TOOL_NAME } from '@magnet/runtime-contracts';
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
) => (await turnSetup(d, REQ, { tools: REFS }, gates, sub)).offer.tools.map((t) => t.modelName);

describe('turnSetup sub-agent turns', () => {
  const ceiling = { depth: 1, skills: [], ceiling: [{ tool_id: 'docs', actions: ['read'] }] };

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

  it('offers a room lead delegate_task but never spawn_subagent', async () => {
    const roomLead = { messaging: false, solo: false, delegateTo: ['b'], spawn: false };
    const got = await names(deps(2), undefined, roomLead);
    expect(got).toContain('delegate_task');
    expect(got).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(got).not.toContain('send_agent_message');
  });

  it('withholds only spawn_subagent from a task delegated out of a room', async () => {
    // Such a task runs outside the room, so it still messages; delegationTargets gave it no targets.
    const delegatedFromRoom = { messaging: true, solo: true, delegateTo: [], spawn: false };
    const got = await names(deps(2), undefined, delegatedFromRoom);
    expect(got).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(got).toContain('send_agent_message');
    expect(got).toEqual(expect.arrayContaining(['docs_read', 'docs_write', 'mail_send']));
  });
});

describe('applyCeiling', () => {
  it('keeps only shared tools and actions', () => {
    expect(applyCeiling(REFS, [{ tool_id: 'docs', actions: ['read', 'delete'] }])).toEqual([
      { toolId: 'docs', version: 1, actions: ['read'] },
    ]);
  });
});
