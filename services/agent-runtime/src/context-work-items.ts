import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, workItemTransitionedPayloadSchema } from '@magnet/runtime-contracts';
import type { AgentTool, RunContext, WorkItemChange } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { encodeTime } from 'ulid';
import type { CapLogger } from './agent-message-dropped.js';
import type { RuntimeActivityDeps } from './activities.js';
import { bareHandle } from './room-context.js';

export const WORK_ITEM_TOOL_ID = 'work_item';
const SHOW_ACTION = 'show';

export const WORK_ITEMS_CHANGED_MAX = 10;
const EVENTS_READ = 200;
const CANDIDATE_ITEMS = 20;
const MAX_AGE_MS = 604_800_000;
const ULID_TIME_CHARS = 10;
const ULID_RANDOM_CHARS = 16;
const HANDLE_MAX = 64;
const SAFE_HANDLE = /^[A-Za-z0-9._-]+$/;
const WATCHED_ROLES: readonly string[] = ['assigner', 'waiting_on', 'owner'];

const SELECT_PREVIOUS_TASK = `SELECT t.id::text AS id FROM runtime.task t
  WHERE t.owner_agent_id = $1 AND t.id < $2
    AND NOT EXISTS (SELECT 1 FROM runtime.sub_agent s WHERE s.child_task_id = t.id)
  ORDER BY t.id DESC LIMIT 1`;

const SELECT_TRANSITIONS = `SELECT e.occurred_at, e.payload FROM event_log.event e
  WHERE e.user_id = $1 AND e.type = '${EVENT_TYPES.workItemTransitioned}'
    AND e.trust = 'system' AND e.source = 'agent-runtime'
    AND e.id > $2 AND e.payload->>'actorAgentId' <> $3
    AND e.id::text IS DISTINCT FROM
      (SELECT t.source_event_id::text FROM runtime.task t WHERE t.id::text = $4)
  ORDER BY e.id DESC LIMIT ${String(EVENTS_READ)}`;

const SELECT_ROLES = `SELECT x.id, runtime.work_item_snapshot(x.id::public.ulid, $2::public.ulid)->>'role' AS role
  FROM unnest($1::text[]) AS x(id)`;

interface Row {
  occurred_at: Date;
  payload: unknown;
}

export type WorkItemsChangedDeps = Pick<RuntimeActivityDeps, 'pool' | 'agents'> & {
  logger?: CapLogger;
};

function ulidFloor(ms: number): string {
  return encodeTime(Math.max(ms, 0), ULID_TIME_CHARS) + '0'.repeat(ULID_RANDOM_CHARS);
}

async function windowStart(c: pg.PoolClient, agentId: string, taskId: string): Promise<string> {
  const prev = await c.query<{ id: string }>(SELECT_PREVIOUS_TASK, [agentId, taskId]);
  const floor = ulidFloor(Date.now() - MAX_AGE_MS);
  const previous = prev.rows[0]?.id ?? floor;
  return previous > floor ? previous : floor;
}

function foldByItem(rows: readonly Row[], userId: string): WorkItemChange[] {
  const byItem = new Map<string, WorkItemChange>();
  for (const row of rows) {
    const parsed = workItemTransitionedPayloadSchema.safeParse(row.payload);
    if (!parsed.success || parsed.data.userId !== userId) continue;
    const p = parsed.data;
    const seen = byItem.get(p.itemId);
    const refChanged = p.refChanged || seen?.refChanged === true;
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

function plainHandle(handle: string | undefined): string | undefined {
  const bare = bareHandle(handle ?? '');
  return bare.length > 0 && bare.length <= HANDLE_MAX && SAFE_HANDLE.test(bare) ? bare : undefined;
}

type RosterHandle = { id: string; handle: string };

async function handleOf(
  deps: WorkItemsChangedDeps,
  req: { userId: string },
  agentId: string,
  page?: readonly RosterHandle[],
): Promise<string | undefined> {
  const cached = page?.find((a) => a.id === agentId);
  if (cached !== undefined) return plainHandle(cached.handle);
  try {
    const agent = await deps.agents.getAgent({ userId: req.userId, agentId });
    return plainHandle(agent.handle);
  } catch {
    return undefined;
  }
}

async function withHandles(
  deps: WorkItemsChangedDeps,
  req: { userId: string },
  changes: readonly WorkItemChange[],
  page?: readonly RosterHandle[],
): Promise<WorkItemChange[]> {
  const actors = [...new Set(changes.map((c) => c.actorId))];
  const found = await Promise.all(
    actors.map(async (id) => [id, await handleOf(deps, req, id, page)] as const),
  );
  const handles = new Map(found);
  return changes.map((c) => {
    const actorHandle = handles.get(c.actorId);
    return actorHandle === undefined ? c : { ...c, actorHandle };
  });
}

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

function offersShow(tools: readonly AgentTool[]): boolean {
  return tools.some((t) => t.toolId === WORK_ITEM_TOOL_ID && t.action === SHOW_ACTION);
}

export async function workItemsChanged(
  deps: WorkItemsChangedDeps,
  req: { userId: string; agentId: string; taskId: string | undefined },
  tools: readonly AgentTool[],
  page?: readonly RosterHandle[],
): Promise<Pick<RunContext, 'workItemsChanged'>> {
  const { taskId } = req;
  if (taskId === undefined || !offersShow(tools)) return {};
  try {
    const found = await withUserContext(deps.pool, req.userId, (c) =>
      watchedChanges(c, { ...req, taskId }),
    );
    if (found.length === 0) return {};
    return { workItemsChanged: await withHandles(deps, req, found, page) };
  } catch (err) {
    logLookupFailure(deps.logger, req.agentId, err);
    return {};
  }
}
