import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, workItemTransitionedPayloadSchema } from '@magnet/runtime-contracts';
import type { AgentTool, RunContext, WorkItemChange } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { encodeTime } from 'ulid';
import type { CapLogger } from './agent-message-dropped.js';
import type { RuntimeActivityDeps } from './activities.js';
import { bareHandle } from './room-context.js';

/** The tool whose `show` action the block points at; an agent without it gets no block. */
export const WORK_ITEM_TOOL_ID = 'work_item';
const SHOW_ACTION = 'show';

/** Most items the block lists. */
export const WORK_ITEMS_CHANGED_MAX = 10;
/** Most transition events read, and most distinct items whose role is then checked. */
const EVENTS_READ = 200;
const CANDIDATE_ITEMS = 20;
/** The window never reaches back further than this, whatever the previous task's age. */
const MAX_AGE_MS = 604_800_000; // 7 days
const ULID_TIME_CHARS = 10;
const ULID_RANDOM_CHARS = 16;
/** The longest handle shown; a longer one is shown as the agent's id. */
const HANDLE_MAX = 64;
/** What a handle may hold: no markup, no entity, no whitespace. */
const SAFE_HANDLE = /^[A-Za-z0-9._-]+$/;
/**
 * The roles of the agent on an item that make another agent's change worth telling: it assigned
 * the item, waits on it, or owns it (a handoff back to the assigner makes it the owner, and its
 * wake may have been held by the budget or the Guard, so this is the line that is always there).
 * An agent that only holds an access row (an earlier owner) is not told.
 */
const WATCHED_ROLES: readonly string[] = ['assigner', 'waiting_on', 'owner'];

/**
 * The previous task of the agent that is not a sub-agent's: its id is the start of the window
 * (task ids are ULIDs, so an id compares as a time).
 */
const SELECT_PREVIOUS_TASK = `SELECT t.id::text AS id FROM runtime.task t
  WHERE t.owner_agent_id = $1 AND t.id < $2
    AND NOT EXISTS (SELECT 1 FROM runtime.sub_agent s WHERE s.child_task_id = t.id)
  ORDER BY t.id DESC LIMIT 1`;

/**
 * Transitions of the tenant after the window start, by another agent, newest first. Only the
 * events agent-runtime's own work-item functions write (system trust). The event that woke this
 * very task is left out: the task's own thread already shows it.
 */
const SELECT_TRANSITIONS = `SELECT e.occurred_at, e.payload FROM event_log.event e
  WHERE e.user_id = $1 AND e.type = '${EVENT_TYPES.workItemTransitioned}'
    AND e.trust = 'system' AND e.source = 'agent-runtime'
    AND e.id > $2 AND e.payload->>'actorAgentId' <> $3
    AND e.id::text IS DISTINCT FROM
      (SELECT t.source_event_id::text FROM runtime.task t WHERE t.id::text = $4)
  ORDER BY e.id DESC LIMIT ${String(EVENTS_READ)}`;

/**
 * The agent's role on each item now, or NULL when it is no party to it. work_item_snapshot (0262,
 * 0294) is the one function runtime_service may call on items: it checks the tenant and the role
 * itself. Only the role is projected, so no item text leaves the database.
 */
const SELECT_ROLES = `SELECT x.id, runtime.work_item_snapshot(x.id::public.ulid, $2::public.ulid)->>'role' AS role
  FROM unnest($1::text[]) AS x(id)`;

/** One transition as read: the payload is checked by the strict schema before it is used. */
interface Row {
  occurred_at: Date;
  payload: unknown;
}

/** The deps of the lookup. */
export type WorkItemsChangedDeps = Pick<RuntimeActivityDeps, 'pool' | 'agents'> & {
  logger?: CapLogger;
};

/** The earliest ULID of the instant `ms`: the lower bound of ids created at or after it. */
function ulidFloor(ms: number): string {
  return encodeTime(Math.max(ms, 0), ULID_TIME_CHARS) + '0'.repeat(ULID_RANDOM_CHARS);
}

/** The window start: the previous task's id, but never older than the age cap. */
async function windowStart(c: pg.PoolClient, agentId: string, taskId: string): Promise<string> {
  const prev = await c.query<{ id: string }>(SELECT_PREVIOUS_TASK, [agentId, taskId]);
  const floor = ulidFloor(Date.now() - MAX_AGE_MS);
  const previous = prev.rows[0]?.id ?? floor;
  return previous > floor ? previous : floor;
}

/**
 * The checked transitions of one tenant folded to one entry per item, newest first (rows come
 * newest first). The entry shows the newest change (rev, state reached, actor, time); `from` is
 * the state before the oldest change in the window and a ref change anywhere in it is kept.
 */
function foldByItem(rows: readonly Row[], userId: string): WorkItemChange[] {
  const byItem = new Map<string, WorkItemChange>();
  for (const row of rows) {
    const parsed = workItemTransitionedPayloadSchema.safeParse(row.payload);
    if (!parsed.success || parsed.data.userId !== userId) continue;
    const p = parsed.data;
    const seen = byItem.get(p.itemId);
    const refChanged = p.refChanged || seen?.refChanged === true;
    // A state change never keeps the state (no self edge); a handoff may.
    const handedOff = (p.from === p.to && !p.refChanged) || seen?.handedOff === true;
    byItem.set(p.itemId, {
      ...(seen ?? {
        ...{ itemId: p.itemId, rev: p.rev, to: p.to, actorId: p.actorAgentId },
        at: row.occurred_at.toISOString(),
      }),
      ...{
        from: p.from,
        ...(refChanged ? { refChanged } : {}),
        ...(handedOff ? { handedOff } : {}),
      },
    });
  }
  return [...byItem.values()];
}

/** The folded changes of items the agent is the assigner of or waits on, at most the cap. */
async function watchedChanges(
  c: pg.PoolClient,
  req: { userId: string; agentId: string; taskId: string },
): Promise<WorkItemChange[]> {
  const start = await windowStart(c, req.agentId, req.taskId);
  const found = await c.query<Row>(SELECT_TRANSITIONS, [
    req.userId,
    start,
    req.agentId,
    req.taskId,
  ]);
  const candidates = foldByItem(found.rows, req.userId).slice(0, CANDIDATE_ITEMS);
  if (candidates.length === 0) return [];
  const ids = candidates.map((i) => i.itemId);
  const roles = await c.query<{ id: string; role: string | null }>(SELECT_ROLES, [
    ids,
    req.agentId,
  ]);
  const watched = new Set(
    roles.rows.filter((r) => WATCHED_ROLES.includes(r.role ?? '')).map((r) => r.id),
  );
  return candidates.filter((i) => watched.has(i.itemId)).slice(0, WORK_ITEMS_CHANGED_MAX);
}

/** A handle as shown: the registry's handle when it is plain, else undefined (the id is shown). */
function plainHandle(handle: string | undefined): string | undefined {
  const bare = bareHandle(handle ?? '');
  return bare.length > 0 && bare.length <= HANDLE_MAX && SAFE_HANDLE.test(bare) ? bare : undefined;
}

/** The handle of one actor from the owner-scoped registry; undefined on a miss or a failure. */
async function handleOf(
  deps: WorkItemsChangedDeps,
  req: { userId: string },
  agentId: string,
): Promise<string | undefined> {
  try {
    const agent = await deps.agents.getAgent({ userId: req.userId, agentId });
    return plainHandle(agent.handle);
  } catch {
    return undefined;
  }
}

/** The changes with each actor's handle where one resolves (the actor's id is always kept). */
async function withHandles(
  deps: WorkItemsChangedDeps,
  req: { userId: string },
  changes: readonly WorkItemChange[],
): Promise<WorkItemChange[]> {
  const actors = [...new Set(changes.map((c) => c.actorId))];
  const found = await Promise.all(
    actors.map(async (id) => [id, await handleOf(deps, req, id)] as const),
  );
  const handles = new Map(found);
  return changes.map((c) => {
    const actorHandle = handles.get(c.actorId);
    return actorHandle === undefined ? c : { ...c, actorHandle };
  });
}

/** Logs a failed lookup; the turn runs on without the block. */
function logLookupFailure(logger: CapLogger | undefined, agentId: string, err: unknown): void {
  logger?.warn(
    {
      event: 'work_items_changed.lookup_failed',
      agentId,
      error: err instanceof Error ? err.message : String(err),
    },
    'work items changed lookup failed; the turn runs without the block',
  );
}

/** Whether the turn's tools include work_item show (the block ends by pointing at it). */
function offersShow(tools: readonly AgentTool[]): boolean {
  return tools.some((t) => t.toolId === WORK_ITEM_TOOL_ID && t.action === SHOW_ACTION);
}

/**
 * The `workItemsChanged` context field: items the agent assigned or waits on that another agent
 * changed since the start of the agent's previous task (ADR 0003, #1428). Ids, enums, the
 * revision, the actor's handle and a time only: never an item's title, ref or fact, so no
 * agent-written text and no taint comes in through it. Read under the user's row-level security,
 * bound to the tenant and to the agent's own role. Nothing when the agent has no work_item show
 * tool, the turn has no task, nothing changed, or the lookup fails (logged; the turn runs on).
 * @param deps - pool, agent registry and optional logger.
 * @param req - the user, the agent and the task whose context this is.
 * @param tools - the tools offered this turn.
 * @returns the field, or nothing to add.
 */
export async function workItemsChanged(
  deps: WorkItemsChangedDeps,
  req: { userId: string; agentId: string; taskId: string | undefined },
  tools: readonly AgentTool[],
): Promise<Pick<RunContext, 'workItemsChanged'>> {
  const { taskId } = req;
  if (taskId === undefined || !offersShow(tools)) return {};
  try {
    const found = await withUserContext(deps.pool, req.userId, (c) =>
      watchedChanges(c, { ...req, taskId }),
    );
    if (found.length === 0) return {};
    return { workItemsChanged: await withHandles(deps, req, found) };
  } catch (err) {
    logLookupFailure(deps.logger, req.agentId, err);
    return {};
  }
}
