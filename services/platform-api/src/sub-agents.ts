import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SubAgentView, SubAgentsResponse } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';

export const TASK_SUB_AGENTS_PATH = /^\/v1\/tasks\/([^/]+)\/sub-agents$/;

export interface SubAgentsDeps {
  pool: pg.Pool;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const SUB_AGENTS_LIST_MAX = 200;

const TASK_SQL = 'SELECT 1 FROM runtime.task WHERE id = $1';
const LIST_SQL = `SELECT id, name, status, depth, parent_sub_agent_id, tools_ceiling, skills,
    isolation, workspace_path, workspace_changed, model_provider, model_id, model_tier,
    model_source, created_at, ended_at
  FROM runtime.sub_agent
  WHERE parent_task_id = $1 OR root_task_id = $1
  ORDER BY created_at, id LIMIT $2`;

const WAITING_MAX_HOPS = 20;

const WAITING_SQL = `WITH RECURSIVE chain(task_id, hop) AS (
    SELECT parent_task_id, 1 FROM runtime.task WHERE id = $1 AND parent_task_id IS NOT NULL
    UNION ALL
    SELECT t.parent_task_id, c.hop + 1 FROM chain c JOIN runtime.task t ON t.id = c.task_id
      WHERE t.parent_task_id IS NOT NULL AND c.hop < ${String(WAITING_MAX_HOPS)})
  SELECT root_task_id AS task_id, 0 AS ord, 'sub_agent' AS kind FROM runtime.sub_agent
    WHERE child_task_id = $1
  UNION ALL SELECT parent_task_id, 1, 'sub_agent' FROM runtime.sub_agent WHERE child_task_id = $1
  UNION ALL SELECT task_id, 1 + hop, 'delegation' FROM chain
  ORDER BY ord`;

export type WaitingKind = 'sub_agent' | 'delegation';

export interface WaitingTask {
  taskId: string;
  kind: WaitingKind;
}

export async function fetchWaitingTasks(
  pool: pg.Pool,
  userId: string,
  childTaskId: string,
): Promise<WaitingTask[]> {
  const res = await withUserContext(pool, userId, (c) =>
    c.query<{ task_id: string; kind: WaitingKind }>(WAITING_SQL, [childTaskId]),
  );
  const seen = new Set<string>([childTaskId]);
  const waiting: WaitingTask[] = [];
  for (const { task_id: taskId, kind } of res.rows) {
    if (seen.has(taskId)) continue;
    seen.add(taskId);
    waiting.push({ taskId, kind });
  }
  return waiting;
}

interface SubAgentRow {
  id: string;
  name: string;
  status: SubAgentView['status'];
  depth: number;
  parent_sub_agent_id: string | null;
  tools_ceiling: unknown;
  skills: unknown;
  isolation: SubAgentView['isolation'];
  workspace_path: string | null;
  workspace_changed: boolean | null;
  model_provider: string | null;
  model_id: string | null;
  model_tier: SubAgentView['model_tier'];
  model_source: SubAgentView['model_source'];
  created_at: Date;
  ended_at: Date | null;
}

function toTools(raw: unknown): SubAgentView['tools'] {
  if (!Array.isArray(raw)) return [];
  return raw.map((t: unknown) => {
    if (typeof t === 'string') return { tool_id: t, actions: [] };
    const o = (t ?? {}) as { tool_id?: unknown; actions?: unknown };
    const actions = Array.isArray(o.actions) ? o.actions.map(String) : [];
    return { tool_id: String(o.tool_id ?? ''), actions };
  });
}

function toSkills(raw: unknown): SubAgentView['skills'] {
  if (!Array.isArray(raw)) return [];
  return raw.map((s: unknown) => {
    if (typeof s === 'string') return { key: s, name: s };
    const o = (s ?? {}) as { key?: unknown; name?: unknown };
    const key = String(o.key ?? '');
    return { key, name: typeof o.name === 'string' ? o.name : key };
  });
}

function iso(d: Date | string): string {
  return d instanceof Date ? d.toISOString() : d;
}

export function toSubAgent(r: SubAgentRow): SubAgentView {
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    depth: r.depth,
    parent_sub_agent_id: r.parent_sub_agent_id,
    tools: toTools(r.tools_ceiling),
    skills: toSkills(r.skills),
    isolation: r.isolation,
    workspace_path: r.workspace_path,
    workspace_changed: r.workspace_changed,
    model_provider: r.model_provider ?? null,
    model_id: r.model_id ?? null,
    model_tier: r.model_tier ?? null,
    model_source: r.model_source ?? null,
    created_at: iso(r.created_at),
    ended_at: r.ended_at === null ? null : iso(r.ended_at),
  };
}

export function isSubAgentsRoute(method: string | undefined, path: string): boolean {
  return method === 'GET' && TASK_SUB_AGENTS_PATH.test(path);
}

async function handleSubAgents(
  deps: SubAgentsDeps,
  userId: string,
  path: string,
  res: ServerResponse,
): Promise<void> {
  const taskId = TASK_SUB_AGENTS_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(taskId)) return sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid task id');
  const rows = await withUserContext(deps.pool, userId, async (c) => {
    const task = await c.query(TASK_SQL, [taskId]);
    if (task.rows.length === 0) return undefined;
    return (await c.query<SubAgentRow>(LIST_SQL, [taskId, SUB_AGENTS_LIST_MAX + 1])).rows;
  });
  if (rows === undefined) return sendError(res, HTTP_NOT_FOUND, 'not_found', 'task not found');
  const listed = rows.slice(0, SUB_AGENTS_LIST_MAX).map(toSubAgent);
  const truncated = rows.length > SUB_AGENTS_LIST_MAX ? { truncated: true } : {};
  sendJson(res, HTTP_OK, { sub_agents: listed, ...truncated } satisfies SubAgentsResponse);
}

export function dispatchSubAgents(
  deps: SubAgentsDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isSubAgentsRoute(req.method, path)) return null;
  return handleSubAgents(deps, userId, path, res);
}
