import { withUserContext } from '@magnet/db';
import type { SpawnToolInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { COMPUTER_SETTINGS_TIMEOUT_MS } from './context-environment.js';
import { loadDevSettings } from './dev-settings.js';
import { DEFAULT_SUB_AGENT_WAVE_WIDTH } from './sub-agent-limits.js';
import type { Parent, SubAgentDeps } from './sub-agent-types.js';

const MIB_PER_BUILDER = 2048;

const WAVE_FULL =
  'plan_task: the wave is full: as many sub-agents of this plan are running as may run at once; spawn this task again when one of them has ended';

const SAME_TASK = 'plan_task: a sub-agent is already building this task';

const clashText = (task: string): string =>
  `plan_task: task ${task} is still being built and names some of the same files; wait for it or change the plan`;

const LOCK_PLAN_LIMIT = `SELECT pg_advisory_xact_lock(hashtextextended('plans:' || p.user_id || ':' || p.agent_id, 0))
  FROM runtime.plan p WHERE p.id = $1`;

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

export type WaveWidthDeps = Pick<SubAgentDeps, 'pool' | 'limits' | 'computerRuntime' | 'logger'>;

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

export async function insertWaveWidth(
  deps: WaveWidthDeps,
  input: { userId: string; parentAgentId: string },
  checked: { call: SpawnToolInput; review?: unknown },
): Promise<{ waveWidth?: number }> {
  if (checked.call.plan_task === undefined || checked.review !== undefined) return {};
  const ids = { userId: input.userId, agentId: input.parentAgentId };
  return { waveWidth: await waveWidth(deps, ids) };
}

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
