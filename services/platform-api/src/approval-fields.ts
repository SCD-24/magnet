import type { Client } from '@connectrpc/connect';
import { ApprovalScope } from '@magnet/guard-proto';
import type { PolicyGuard } from '@magnet/guard-proto';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';

/**
 * Origin of an approval: a list of {host, firstSeen, via} objects, or null when unknown.
 * It is untrusted display data; it is returned as data and nothing branches on its contents.
 * @param value - the parsed value (a jsonb column, or JSON.parse output).
 * @returns the list, or null for anything that is not a list.
 */
export function normalizeOrigin(value: unknown): unknown[] | null {
  return Array.isArray(value) ? (value as unknown[]) : null;
}

/**
 * Parse the guard's `origin_json`. Absent and malformed both mean unknown (null), never `[]`.
 * @param json - origin_json as sent by the guard.
 * @returns the origin list, or null when unknown.
 */
export function parseOriginJson(json: string | undefined): unknown[] | null {
  if (json === undefined) return null;
  try {
    return normalizeOrigin(JSON.parse(json));
  } catch {
    return null;
  }
}

const TASKS_SQL = 'SELECT id, run_id, status FROM runtime.task WHERE id = ANY($1)';

/** What one page of approvals needs from its tasks. */
export interface PageTasks {
  /** Run id by task id; a task with no run, or none found, is absent. */
  runs: Map<string, string>;
  /** Ids of the tasks whose status is cancelled. */
  cancelled: Set<string>;
}

/**
 * Look up the run id and status of each task in one query, scoped to the caller by row-level
 * security.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param taskIds - task ids of one page.
 * @returns run ids and cancelled task ids.
 */
export async function pageTasks(
  pool: pg.Pool,
  userId: string,
  taskIds: string[],
): Promise<PageTasks> {
  const out: PageTasks = { runs: new Map(), cancelled: new Set() };
  if (taskIds.length === 0) return out;
  const res = await withUserContext(pool, userId, (c) =>
    c.query<{ id: string; run_id: string | null; status: string }>(TASKS_SQL, [
      [...new Set(taskIds)],
    ]),
  );
  for (const r of res.rows) {
    if (r.run_id !== null) out.runs.set(r.id, r.run_id);
    if (r.status === 'cancelled') out.cancelled.add(r.id);
  }
  return out;
}

/** Decision scopes a client may name; a missing scope means once. */
export const SCOPES = ['once', 'run'] as const;

/**
 * Map the API scope to the guard's.
 * @param scope - the body's scope; undefined means once.
 * @returns the guard enum value.
 */
export function guardScope(scope: (typeof SCOPES)[number] | undefined): ApprovalScope {
  return scope === 'run' ? ApprovalScope.RUN : ApprovalScope.ONCE;
}

type GuardApproval = Awaited<
  ReturnType<Client<typeof PolicyGuard>['listAgentApprovals']>
>['approvals'][number];

const MS_PER_SECOND = 1000;
const NS_PER_MS = 1_000_000;

function isoOf(ts: { seconds: bigint; nanos: number } | undefined): string | null {
  if (ts === undefined) return null;
  return new Date(
    Number(ts.seconds) * MS_PER_SECOND + Math.floor(ts.nanos / NS_PER_MS),
  ).toISOString();
}

function parseArguments(json: string): unknown {
  if (json === '') return null;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

/**
 * Shape one guard-listed approval for the API.
 * @param a - the guard's approval.
 * @param runId - the run of its task, when it has one.
 * @returns the API approval.
 */
export function toAgentApproval(
  a: GuardApproval,
  runId: string | undefined,
): Record<string, unknown> {
  return {
    id: a.id,
    taskId: a.taskId,
    agentId: a.agentId,
    action: {
      toolRef: a.toolRef === '' ? null : a.toolRef,
      destination: a.destination === '' ? null : a.destination,
      arguments: parseArguments(a.argumentsJson),
    },
    riskClass: a.riskClass,
    actionHash: a.actionHash,
    status: a.status,
    expiresAt: isoOf(a.expiresAt),
    decidedAt: isoOf(a.decidedAt),
    convertible: a.convertible,
    notConvertibleReason: a.notConvertibleReason,
    origin: parseOriginJson(a.originJson),
    destinationGate: a.destinationGate === true,
    runId: runId ?? null,
  };
}
