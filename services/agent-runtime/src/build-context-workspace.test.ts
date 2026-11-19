import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { SPAWN_SUBAGENT_TOOL_NAME } from '@magnet/runtime-contracts';
import type { RuntimeActivityDeps } from './activities.js';
import { buildContextActivity } from './build-context.js';
import type { WorkspaceClient } from './sub-agent-workspace.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAY';

const SUB_AGENT_SQL = 'FROM runtime.sub_agent WHERE';
const SUB_ROW = { depth: 1, tools_ceiling: [], skills: [], model_provider: null, model_id: null };
// The folder and branch a git-worktree workspace is stored with (see sub-agent-insert.ts).
const FOLDER = {
  workspace_path: `/home/u/.sub-agents/${TASK}`,
  workspace_branch: `sub/${TASK}`,
};

/** A pool answering every read with no rows, except the sub-agent query with `subRow`. */
function pool(subRow: object | undefined): pg.Pool {
  const query = (sql: string) => {
    const rows = subRow !== undefined && sql.includes(SUB_AGENT_SQL) ? [subRow] : [];
    return Promise.resolve({ rows, rowCount: rows.length });
  };
  const client = { query, release: () => undefined };
  return { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
}

const WORKSPACES: WorkspaceClient = { prepare: vi.fn(), finish: vi.fn() };

/** One buildContext for TASK; `subRow` is its sub-agent row, if any. */
async function build(subRow: object | undefined, workspaces?: WorkspaceClient) {
  const deps: RuntimeActivityDeps = {
    pool: pool(subRow),
    memory: { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) },
    agents: {
      getAgent: vi.fn().mockResolvedValue({ instructions: 'i', modelClass: 'm', tools: [] }),
      listAgents: vi.fn().mockResolvedValue({ agents: [] }),
      resolveHandle: vi.fn(),
    },
    subAgentLimits: { maxConcurrent: 20, maxDepth: 3, maxTotal: 50 },
    ...(workspaces === undefined ? {} : { workspaces }),
  };
  // Messaging on: spawn_subagent is offered only where send_agent_message is.
  return buildContextActivity(
    deps,
    true,
  )({ userId: USER, agentId: AGENT, threadId: THREAD, taskId: TASK });
}

describe('buildContext sub-agent working folders', () => {
  it('passes a sub-agent its working folder and branch', async () => {
    const out = await build({ ...SUB_ROW, ...FOLDER });
    expect(out.context.subAgent?.workspace).toEqual({
      path: FOLDER.workspace_path,
      branch: FOLDER.workspace_branch,
    });
  });

  it('gives no workspace for a row without a folder, null or missing', async () => {
    for (const row of [SUB_ROW, { ...SUB_ROW, workspace_path: null, workspace_branch: null }]) {
      const out = await build(row);
      expect(out.context.subAgent).toBeDefined();
      expect(out.context.subAgent).not.toHaveProperty('workspace');
    }
  });

  it('offers repo and isolation only when a workspaces client is wired', async () => {
    const props = async (w?: WorkspaceClient) => {
      const out = await build(undefined, w);
      const spawn = out.tools.find((t) => t.modelName === SPAWN_SUBAGENT_TOOL_NAME);
      return Object.keys((spawn?.inputSchema as { properties: object }).properties);
    };
    expect(await props(WORKSPACES)).toEqual(expect.arrayContaining(['repo', 'isolation']));
    expect(await props()).not.toContain('repo');
  });
});
