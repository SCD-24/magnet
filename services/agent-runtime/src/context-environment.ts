import { SYSTEM_GUIDANCE_SECTIONS } from '@magnet/api-contract/system-guidance';
import { effectiveGuidance, withUserContext } from '@magnet/db';
import type { RunContext } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { CapLogger } from './agent-message-dropped.js';

/** Upper bound on the settings lookup, so a slow computer-runtime cannot stall a task's start. */
const COMPUTER_SETTINGS_TIMEOUT_MS = 5000;

/** The slice of the computer-runtime client the run context needs. */
export interface ComputerSettingsClient {
  getComputerSettings(
    req: { userId: string; agentId: string },
    options: { timeoutMs: number },
  ): Promise<{ isolated: boolean; sharedEnabled: boolean }>;
}

/** What the environment facts are read from. */
export interface EnvironmentDeps {
  pool: pg.Pool;
  /** computer-runtime client; unset when COMPUTER_URL or the RUNTIME_TLS_* trio is not configured. */
  computerRuntime?: ComputerSettingsClient;
  logger?: CapLogger;
}

/** The environment-derived fields of a run context. */
export type EnvironmentFacts = Pick<RunContext, 'computer' | 'unattended' | 'guidance'>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Where the agent's computer runs now, read fresh so a placement change shows on its next task.
 * 'unknown' when the lookup failed or no computer-runtime client is wired.
 */
async function computerPlacement(
  deps: EnvironmentDeps,
  ids: { userId: string; agentId: string },
): Promise<NonNullable<RunContext['computer']>> {
  if (deps.computerRuntime === undefined) return 'unknown';
  try {
    const s = await deps.computerRuntime.getComputerSettings(ids, {
      timeoutMs: COMPUTER_SETTINGS_TIMEOUT_MS,
    });
    return { isolated: s.isolated, sharedEnabled: s.sharedEnabled };
  } catch (err) {
    deps.logger?.warn(
      { event: 'computer.settings_unreadable', agentId: ids.agentId, error: errorMessage(err) },
      'computer settings unreadable; the agent is told its placement is unknown',
    );
    return 'unknown';
  }
}

/** The built-in guidance texts, used when the user's overrides cannot be read. */
function defaultGuidance(): NonNullable<RunContext['guidance']> {
  return SYSTEM_GUIDANCE_SECTIONS.map((s) => ({ key: s.key, text: s.defaultText }));
}

/**
 * The user's effective system guidance. A failed read is logged and falls back to the defaults,
 * so the task still runs with the built-in guidance.
 */
async function userGuidance(
  deps: EnvironmentDeps,
  userId: string,
): Promise<NonNullable<RunContext['guidance']>> {
  try {
    return await withUserContext(deps.pool, userId, (c) =>
      effectiveGuidance(c, userId, SYSTEM_GUIDANCE_SECTIONS),
    );
  } catch (err) {
    deps.logger?.warn(
      { event: 'guidance.unreadable', error: errorMessage(err) },
      'system guidance unreadable; using the defaults',
    );
    return defaultGuidance();
  }
}

/**
 * The run-context fields read from the environment at task start.
 * @param deps - pool, optional computer-runtime client and logger.
 * @param req - the task's user and agent; `computerGuidance` when a computer tool is offered
 *   (the only case that reads the placement); `unattended` for a task with no user present.
 * @returns fields to spread into the run context; `computer` and `unattended` only when they apply.
 */
export async function environmentFacts(
  deps: EnvironmentDeps,
  req: { userId: string; agentId: string; computerGuidance?: boolean; unattended?: boolean },
): Promise<EnvironmentFacts> {
  const { userId, agentId } = req;
  const [computer, guidance] = await Promise.all([
    req.computerGuidance === true ? computerPlacement(deps, { userId, agentId }) : undefined,
    userGuidance(deps, userId),
  ]);
  return {
    ...(computer === undefined ? {} : { computer }),
    ...(req.unattended === true ? { unattended: true } : {}),
    guidance,
  };
}
