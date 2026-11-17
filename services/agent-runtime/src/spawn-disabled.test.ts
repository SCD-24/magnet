import { SPAWN_SUBAGENT_TOOL_NAME } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createRuntimeActivities } from './activities.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';

/** The offered tool names of a solo task's turn for an agent with `spawnDisabled`. */
async function offered(spawnDisabled: boolean) {
  const query = vi.fn(() => Promise.resolve({ rows: [], rowCount: 0 }));
  const pool = {
    connect: () => Promise.resolve({ query, release: vi.fn() }),
  } as unknown as pg.Pool;
  const memory = { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) };
  const agents = {
    getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'triage', spawnDisabled }),
    listAgents: vi.fn().mockResolvedValue({ agents: [] }),
    resolveHandle: vi.fn(),
  };
  const acts = createRuntimeActivities({
    ...{ pool, memory, agents, guard: { proposeAction: vi.fn() } },
    subAgentLimits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 50 },
  });
  const out = await acts.buildContext({
    ...{ userId: USER, agentId: AGENT, threadId: TASK, taskId: TASK },
  });
  return out.tools.map((t) => t.modelName);
}

describe('buildContext spawn offer for an agent with spawning disabled', () => {
  it('does not offer spawn_subagent, still offering messaging', async () => {
    const names = await offered(true);
    expect(names).not.toContain(SPAWN_SUBAGENT_TOOL_NAME);
    expect(names).toContain('send_agent_message');
  });

  it('offers spawn_subagent when spawning is not disabled', async () => {
    expect(await offered(false)).toContain(SPAWN_SUBAGENT_TOOL_NAME);
  });
});
