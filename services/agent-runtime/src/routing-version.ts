import { Code, ConnectError } from '@connectrpc/connect';
import type { EventRow, RoutingDeps, VersionLookup } from './routing.js';

export class MissingActiveVersionError extends Error {
  constructor(readonly agentId: string) {
    super(`no active definition version for agent ${agentId}; task not created`);
    this.name = 'MissingActiveVersionError';
  }
}

export function abandonedWakeFields(error: unknown, payload: unknown): Record<string, string> {
  if (!(error instanceof MissingActiveVersionError)) return {};
  const threadId = (payload as { threadId?: unknown } | null)?.threadId;
  const code = 'missing_active_version';
  return { code, agentId: error.agentId, ...(typeof threadId === 'string' ? { threadId } : {}) };
}

export function pinnedVersion(version: number | null, agentId: string): number {
  if (version === null) throw new MissingActiveVersionError(agentId);
  return version;
}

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
