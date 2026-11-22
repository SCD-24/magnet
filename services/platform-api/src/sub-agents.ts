import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SubAgentView, SubAgentsResponse } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';

/** Path of the task sub-agents endpoint; capture 1 is the task id. */
export const TASK_SUB_AGENTS_PATH = /^\/v1\/tasks\/([^/]+)\/sub-agents$/;

/** Dependencies of the sub-agents endpoint. */
export interface SubAgentsDeps {
  pool: pg.Pool;
}

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * Most sub-agents one response lists. A root task may create 50 in total by default (20 running at
 * once) and operators may raise that, so this leaves room above the default while keeping the
 * response and the chat's list bounded. The oldest are kept: a parent is always older than its
 * own sub-agents, so a listed sub-agent's parent is listed too.
 */
export const SUB_AGENTS_LIST_MAX = 200;

const TASK_SQL = 'SELECT 1 FROM runtime.task WHERE id = $1';
const LIST_SQL = `SELECT id, name, status, depth, parent_sub_agent_id, tools_ceiling, skills,
    isolation, workspace_path, workspace_changed, model_provider, model_id, model_tier,
    model_source, created_at, ended_at
  FROM runtime.sub_agent
  WHERE parent_task_id = $1 OR root_task_id = $1
  ORDER BY created_at, id LIMIT $2`;

/** Most delegation hops {@link WAITING_SQL} follows up from a task; stops a malformed cycle. */
const WAITING_MAX_HOPS = 20;

// A sub-agent's child names its root and spawner (runtime.sub_agent). A task made by delegate_task
// has no sub_agent row: its parent is only runtime.task.parent_task_id, followed up the chain.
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

/** Why a task waits on a child: it has sub-agents of its own, or it only delegated a task. */
export type WaitingKind = 'sub_agent' | 'delegation';

/** A task that waits on another one, and why. */
export interface WaitingTask {
  taskId: string;
  kind: WaitingKind;
}

/**
 * The tasks that wait on a child task: for a sub-agent, the task that spawned it and the root task
 * of its tree (the one whose chat the user is in); for a task made by delegate_task, its parent
 * and that parent's own parents. A waiting task runs no step, so it sends no liveness of its own;
 * the stream reports the child's liveness for these too. Read under the user's row-level
 * security, so another user's task id finds nothing.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param childTaskId - the task that reported it is alive.
 * @returns the waiting tasks, each once (its sub_agent kind wins over delegation): for a
 *   sub-agent the root first, then the spawner, then any delegation ancestors; for delegation
 *   alone the parent first, then its parents, nearest first. Empty when nothing waits on it.
 */
export async function fetchWaitingTasks(
  pool: pg.Pool,
  userId: string,
  childTaskId: string,
): Promise<WaitingTask[]> {
  const res = await withUserContext(pool, userId, (c) =>
    c.query<{ task_id: string; kind: WaitingKind }>(WAITING_SQL, [childTaskId]),
  );
  const seen = new Set<string>([childTaskId]); // a malformed cycle must not name the task itself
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

/**
 * Shape one runtime.sub_agent row for the API.
 * @param r - the row.
 */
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

/**
 * Whether a request is the task sub-agents route.
 * @param method - HTTP method.
 * @param path - request path.
 */
export function isSubAgentsRoute(method: string | undefined, path: string): boolean {
  return method === 'GET' && TASK_SUB_AGENTS_PATH.test(path);
}

/**
 * Handle `GET /v1/tasks/:id/sub-agents`: the sub-agents of the task (ended ones included), oldest
 * first and at most {@link SUB_AGENTS_LIST_MAX}, RLS-scoped; 404 for an unknown or another user's
 * task. `truncated` is set when the task has more than were listed.
 */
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

/**
 * Route a request to the sub-agents handler.
 * @param deps - database pool.
 * @param userId - authenticated caller.
 * @param req - request.
 * @param path - request path.
 * @param res - response.
 * @returns the handler promise, or null when the request is not the route.
 */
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
