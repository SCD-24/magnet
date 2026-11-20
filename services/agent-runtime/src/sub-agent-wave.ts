import { withUserContext } from '@magnet/db';
import type { SpawnToolInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { COMPUTER_SETTINGS_TIMEOUT_MS } from './context-environment.js';
import { loadDevSettings } from './dev-settings.js';
import { DEFAULT_SUB_AGENT_WAVE_WIDTH } from './sub-agent-limits.js';
import type { Parent, SubAgentDeps } from './sub-agent-types.js';

/** MiB of the VM's memory per plan-task sub-agent running at once. */
const MIB_PER_BUILDER = 2048;

const WAVE_FULL =
  'plan_task: the wave is full: as many sub-agents of this plan are running as may run at once; spawn this task again when one of them has ended';

const SAME_TASK = 'plan_task: a sub-agent is already building this task';

const clashText = (task: string): string =>
  `plan_task: task ${task} is still being built and names some of the same files; wait for it or change the plan`;

// The plan limit lock of the plan's agent: byte for byte the key runtime.plan_limit takes.
const LOCK_PLAN_LIMIT = `SELECT pg_advisory_xact_lock(hashtextextended('plans:' || p.user_id || ':' || p.agent_id, 0))
  FROM runtime.plan p WHERE p.id = $1`;

// A helper row is a sub-agent whose parent row builds the same task of the same plan.
const NOT_HELPER = `NOT EXISTS (SELECT 1 FROM runtime.sub_agent par
    WHERE par.id = s.parent_sub_agent_id AND par.plan_id = s.plan_id
      AND par.plan_task_id = s.plan_task_id)`;

const COUNT_BUILDERS = `SELECT count(*)::int AS n FROM runtime.sub_agent s
  WHERE s.plan_id = $1 AND s.plan_task_id IS NOT NULL AND s.review_id IS NULL
    AND s.status = 'running' AND ${NOT_HELPER}`;

const FIND_BUSY_TASK = `SELECT s.plan_task_id AS task, s.plan_task_id = $2 AS same
  FROM runtime.sub_agent s
  JOIN runtime.plan_task t2 ON t2.plan_id = s.plan_id AND t2.id = s.plan_task_id
  JOIN runtime.plan_task t1 ON t1.plan_id = $1 AND t1.id = $2
  WHERE s.plan_id = $1 AND s.review_id IS NULL AND s.status = 'running' AND ${NOT_HELPER}
    AND (s.plan_task_id = $2
      OR runtime.plan_paths_overlap(t1.files || t1.shared_files, t2.files || t2.shared_files))
  ORDER BY (s.plan_task_id = $2) DESC, s.plan_task_id
  LIMIT 1`;

/** What waveWidth reads: the pool, the configured limits, the computer-runtime client, the logger. */
export type WaveWidthDeps = Pick<SubAgentDeps, 'pool' | 'limits' | 'computerRuntime' | 'logger'>;

/**
 * The width before the memory cap: the user's wave_width for this agent when it is a number, else
 * the deployment's SUB_AGENT_WAVE_WIDTH. A failed settings read is logged and leaves the
 * deployment value; it never blocks a spawn.
 */
async function baseWidth(
  deps: WaveWidthDeps,
  ids: { userId: string; agentId: string },
): Promise<number> {
  const deployment = deps.limits?.waveWidth ?? DEFAULT_SUB_AGENT_WAVE_WIDTH;
  try {
    const set = await withUserContext(deps.pool, ids.userId, (c) =>
      loadDevSettings(c, ids.agentId, null),
    );
    return set.waveWidth ?? deployment;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    deps.logger?.warn(
      { event: 'sub_agent.wave_setting_unreadable', agentId: ids.agentId, reason },
      'wave width setting unreadable; the deployment wave width applies',
    );
    return deployment;
  }
}

/**
 * How many plan-task sub-agents of one plan may run at once: the user's wave_width setting for the
 * agent (else the deployment's SUB_AGENT_WAVE_WIDTH), lowered to one per 2048 MiB of the agent's
 * VM memory (the booted size, else the stored size of an isolated VM, else the default size) and
 * never below one. A failed or empty memory read leaves the width before the cap and is logged;
 * it never blocks a spawn. A network read: never call it in a transaction.
 * @param deps - pool, limits, the computer-runtime client and the logger.
 * @param ids - the spawning agent.
 */
export async function waveWidth(
  deps: WaveWidthDeps,
  ids: { userId: string; agentId: string },
): Promise<number> {
  const width = Math.max(1, await baseWidth(deps, ids));
  if (deps.computerRuntime === undefined) return width;
  try {
    const s = await deps.computerRuntime.getComputerSettings(ids, {
      timeoutMs: COMPUTER_SETTINGS_TIMEOUT_MS,
    });
    const memMib = s.bootedMemMib ?? (s.isolated ? s.memMib : undefined) ?? s.defaultMemMib;
    if (memMib === undefined || memMib <= 0) return width;
    return Math.min(width, Math.max(1, Math.floor(memMib / MIB_PER_BUILDER)));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    deps.logger?.warn(
      { event: 'sub_agent.wave_memory_unreadable', agentId: ids.agentId, reason },
      'VM memory unreadable; the uncapped wave width applies',
    );
    return width;
  }
}

/**
 * The wave width for the insert context: read only for a spawn that names a plan task and is not
 * a review; an empty object for any other spawn. Never call it inside a transaction.
 * @param deps - pool, limits, the computer-runtime client and the logger.
 * @param input - the prepare input (the spawning agent).
 * @param checked - the parsed call and the review facts, if it is a review.
 */
export async function insertWaveWidth(
  deps: WaveWidthDeps,
  input: { userId: string; parentAgentId: string },
  checked: { call: SpawnToolInput; review?: unknown },
): Promise<{ waveWidth?: number }> {
  if (checked.call.plan_task === undefined || checked.review !== undefined) return {};
  const ids = { userId: input.userId, agentId: input.parentAgentId };
  return { waveWidth: await waveWidth(deps, ids) };
}

/**
 * Why a plan-task spawn may not start now; undefined when it may, when the call names no plan
 * task, or when it is a helper of its parent's own task (it takes no place in the wave). Takes the
 * plan limit lock of the plan's agent first, so it runs in turn with the plan writers; the caller
 * already holds the spawn's root lock. Row-level security keeps every read to the user.
 * @param c - a client inside the user's withUserContext, in the insert transaction.
 * @param call - the validated spawn input.
 * @param width - the wave width (see waveWidth).
 * @param parent - the spawning task and its sub-agent row, if any.
 */
export async function waveRefusal(
  c: pg.PoolClient,
  call: SpawnToolInput,
  width: number,
  parent: Parent,
): Promise<string | undefined> {
  const ref = call.plan_task;
  if (ref === undefined) return undefined;
  if (parent.sub?.planId === ref.plan && parent.sub.planTaskId === ref.task) return undefined;
  await c.query(LOCK_PLAN_LIMIT, [ref.plan]);
  const running = await c.query<{ n: number }>(COUNT_BUILDERS, [ref.plan]);
  if ((running.rows[0]?.n ?? 0) >= width) return WAVE_FULL;
  const busy = await c.query<{ task: string; same: boolean }>(FIND_BUSY_TASK, [ref.plan, ref.task]);
  const found = busy.rows[0];
  if (found === undefined) return undefined;
  return found.same ? SAME_TASK : clashText(found.task);
}
