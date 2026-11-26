import type { RunContext } from '@magnet/runtime-contracts';
import type { RuntimeActivityDeps } from './activities.js';
import { DESCRIPTION_MAX, TITLE_MAX, bareHandle } from './room-context.js';
import type { RosterRow } from './room-context.js';

const ROSTER_PAGE_SIZE = 50;
const ROSTER_MAX = 20;
/** One page of the user's agents; undefined (one warning) when it cannot be read. */
export async function readRosterPage(
  deps: Pick<RuntimeActivityDeps, 'agents' | 'logger'>,
  userId: string,
): Promise<RosterRow[] | undefined> {
  if (deps.agents.listAgents === undefined) return undefined;
  try {
    return (await deps.agents.listAgents({ userId, pageSize: ROSTER_PAGE_SIZE })).agents;
  } catch {
    const message = 'buildContext: teammate roster unavailable';
    if (deps.logger === undefined) console.warn(message);
    else deps.logger.warn({ event: 'buildContext.roster_unavailable' }, message);
    return undefined;
  }
}

function toTeammates(page: RosterRow[], agentId: string): NonNullable<RunContext['teammates']> {
  return page
    .map((a) => ({ ...a, handle: bareHandle(a.handle) }))
    .filter((a) => a.id !== agentId && a.handle !== '')
    .sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0))
    .slice(0, ROSTER_MAX)
    .map((a) => ({
      id: a.id,
      handle: a.handle,
      title: (a.name ?? '').slice(0, TITLE_MAX),
      description: (a.description ?? '').slice(0, DESCRIPTION_MAX),
    }));
}

/**
 * The agent's identity and its teammates. A roster that cannot be read leaves teammates unset;
 * it never fails the turn.
 */
export function rosterOf(
  page: RosterRow[] | undefined,
  agentId: string,
  agent: { handle?: string; name?: string },
  withTeammates = true,
): Pick<RunContext, 'self' | 'teammates'> {
  const me = page?.find((a) => a.id === agentId);
  const handle = bareHandle(me?.handle ?? agent.handle ?? '');
  const title = me?.name ?? agent.name ?? '';
  return {
    ...(handle === '' ? {} : { self: { handle, title: title.slice(0, TITLE_MAX) } }),
    ...(page === undefined || !withTeammates ? {} : { teammates: toTeammates(page, agentId) }),
  };
}
