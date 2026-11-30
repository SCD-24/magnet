import { Code, ConnectError } from '@connectrpc/connect';
import type { EventRow, RoutingDeps, VersionLookup } from './routing.js';

/** The owner agent has no readable active definition version, so no task can be created for it yet. */
export class MissingActiveVersionError extends Error {
  constructor(readonly agentId: string) {
    super(`no active definition version for agent ${agentId}; task not created`);
    this.name = 'MissingActiveVersionError';
  }
}

/**
 * The abandon-alert fields for a wake that failed with `error`: for a missing active version its
 * code and the agent and thread of the abandoned message (so the note can be shown there), else none.
 * @param error - the error the wake failed with.
 * @param payload - the abandoned event's payload.
 */
export function abandonedWakeFields(error: unknown, payload: unknown): Record<string, string> {
  if (!(error instanceof MissingActiveVersionError)) return {};
  const threadId = (payload as { threadId?: unknown } | null)?.threadId;
  const code = 'missing_active_version';
  return { code, agentId: error.agentId, ...(typeof threadId === 'string' ? { threadId } : {}) };
}

/**
 * The version to pin on a new task. Never lets a task be created without one: ON CONFLICT DO
 * NOTHING would keep it null on every replay and the Guard refuses all of its tool calls
 * (definition_version_unset). Throwing leaves the event unhandled, so the subscriber retries it
 * a bounded number of times (the version may become readable), then abandons it with an alert.
 * @param version - the registry's active version, null when missing.
 * @param agentId - the task's owner agent, for the error.
 * @throws MissingActiveVersionError when the version is null.
 */
export function pinnedVersion(version: number | null, agentId: string): number {
  if (version === null) throw new MissingActiveVersionError(agentId);
  return version;
}

/**
 * The version to pin on a new task for `agentId`.
 * @returns the active version, or undefined when the registry answers NotFound (archived or
 *   deleted agent: nothing to create, skip like every other handler).
 * @throws MissingActiveVersionError when the agent exists but reports no readable version.
 */
export async function pinnableVersionOf(
  deps: { agents: VersionLookup },
  userId: string,
  agentId: string,
): Promise<number | undefined> {
  let agent: { definitionVersion?: string };
  try {
    agent = await deps.agents.getAgent({ userId, agentId });
  } catch (error) {
    if (ConnectError.from(error).code === Code.NotFound) return undefined;
    throw error;
  }
  const version = Number.parseInt(agent.definitionVersion ?? '', 10);
  if (!Number.isSafeInteger(version)) throw new MissingActiveVersionError(agentId);
  return version;
}

/**
 * {@link pinnableVersionOf}, except that an agent with no active version is handed to
 * `deps.onMissingVersion` (when set) instead of thrown.
 * @param deps - the registry and the optional skip hook.
 * @param row - the wake's source event.
 * @param agentId - the task's owner agent.
 * @returns the version; undefined for an archived or deleted agent; null when skipped by the hook.
 */
export async function versionOrSkipped(
  deps: Pick<RoutingDeps, 'agents' | 'onMissingVersion'>,
  row: EventRow,
  agentId: string,
): Promise<number | undefined | null> {
  try {
    return await pinnableVersionOf(deps, row.user_id, agentId);
  } catch (error) {
    const skip = deps.onMissingVersion;
    if (skip === undefined || !(error instanceof MissingActiveVersionError)) throw error;
    await skip(row, error);
    return null;
  }
}
