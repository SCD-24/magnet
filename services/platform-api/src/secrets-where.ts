import type { ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { listUserSecrets, secretsPlacement } from '@magnet/db';
import type { SecretsPlacement, UserSecretRow } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { sendUpstreamError } from './upstream-errors.js';

const HTTP_OK = 200;
const HTTP_BAD_GATEWAY = 502;
/** Agents asked of the registry per page. */
const AGENT_PAGE = 100;
/** The registry answers a page well inside this. */
const REGISTRY_TIMEOUT_MS = 4000;

/**
 * The state of a secret on one computer; the same words as `secrets list` and the proxy log.
 * `withheld_shared_computer` is never sent now; it stays in the type for clients of older servers.
 */
export type WhereState = 'attached' | 'withheld_shared_computer' | 'needs_window';

/** One computer a secret may reach, as `GET /v1/secrets/where` reports it. */
export interface WhereComputer {
  kind: 'shared' | 'own';
  /** The shared computer's id (empty before it exists), or the agent's id for an own computer. */
  id: string;
  agentIds: string[];
  state: WhereState;
  /** Shared only: a non-isolated agent has root now. Always false on an own computer. */
  rootNow: boolean;
  /** Shared only: root was used there since its system disk was last replaced. */
  rootBefore: boolean;
}

/** The answer for one secret. */
export interface SecretWhereAnswer {
  id: string;
  /** `no_agents_ticked`: a set secret that lists no agent, which no agent can use (#45 W8). */
  secretState: 'ok' | 'no_agents_ticked';
  computers: WhereComputer[];
}

/**
 * The state of a secret on the shared computer, by the egress proxy's rule (#45): a secret ticked for
 * agents is never attached directly there, whether or not root is on (`secret_needs_window`), and an
 * ask-each-time secret needs a window too. A secret that lists no agent is nobody's (#45 W8) and has
 * no line. Root (`rootNow`, `rootBefore`) only decides the warning the page shows, so it is sent
 * with the line and never changes the state. `withheld_shared_computer` is no longer produced (the web app keeps it in its
 * list for an older server).
 */
function sharedState(): WhereState {
  return 'needs_window';
}

/** The shared computer's line for the agents of a secret that run there. */
function sharedComputer(placement: SecretsPlacement, agentIds: string[]): WhereComputer {
  return {
    kind: 'shared',
    id: placement.sharedVm ?? '',
    agentIds,
    state: sharedState(),
    rootNow: placement.rootNow,
    rootBefore: placement.rootBefore,
  };
}

/**
 * The line for an agent with its own computer. The shared-root rule never applies there, but the
 * proxy still holds an ask-each-time secret back until a window is open, so it says `needs_window`.
 */
function ownComputer(row: UserSecretRow, agent: string): WhereComputer {
  return {
    kind: 'own',
    id: agent,
    agentIds: [agent],
    state: row.ask_each_time ? 'needs_window' : 'attached',
    rootNow: false,
    rootBefore: false,
  };
}

/**
 * Where one secret works. Only active agents count; a ticked agent that is archived or gone
 * appears on no computer, so a secret ticked only for such agents has no lines.
 * @param row - a set secret of the caller.
 * @param placement - the caller's computers.
 * @param active - ids of the caller's active agents.
 * @returns the answer for the secret.
 */
export function whereOfSecret(
  row: UserSecretRow,
  placement: SecretsPlacement,
  active: ReadonlySet<string>,
): SecretWhereAnswer {
  // No agent ticked: nobody may use it (#45 W8), so there is no computer to say.
  if (row.agent_ids.length === 0)
    return { id: row.id, secretState: 'no_agents_ticked', computers: [] };
  const isolated = new Set(placement.isolatedAgents);
  const reach = row.agent_ids.filter((a) => active.has(a));
  const computers: WhereComputer[] = [];
  const onShared = reach.filter((a) => !isolated.has(a));
  if (onShared.length > 0) computers.push(sharedComputer(placement, onShared));
  computers.push(...reach.filter((a) => isolated.has(a)).map((a) => ownComputer(row, a)));
  return { id: row.id, secretState: 'ok', computers };
}

/**
 * Every active agent id of the user, across the registry's pages.
 * @param agents - Registry Agents client.
 * @param userId - the caller.
 * @returns the ids.
 */
export async function activeAgentIds(
  agents: Client<typeof Agents>,
  userId: string,
): Promise<string[]> {
  const out: string[] = [];
  let pageToken = '';
  do {
    const page = await agents.listAgents(
      { userId, pageSize: AGENT_PAGE, pageToken },
      { timeoutMs: REGISTRY_TIMEOUT_MS },
    );
    out.push(...page.agents.map((a) => a.id));
    pageToken = page.nextPageToken;
  } while (pageToken !== '');
  return out;
}

/**
 * Handle `GET /v1/secrets/where`: for each of the caller's set secrets, the computers it can reach
 * and its state on each, by the same rule as the egress proxy. The registry is asked after the
 * database read, so a registry failure answers 502 and never a guess.
 * @param res - response.
 * @param read - reads the caller's secrets and placement in one user transaction.
 * @param agents - Registry Agents client.
 * @param userId - the caller.
 */
export async function sendWhere(
  res: ServerResponse,
  read: () => Promise<{ rows: UserSecretRow[]; placement: SecretsPlacement | null }>,
  agents: Client<typeof Agents>,
  userId: string,
): Promise<void> {
  const { rows, placement } = await read();
  if (placement === null) {
    // No tenant means no answer: never a guess that a secret works.
    return sendError(res, HTTP_BAD_GATEWAY, 'bad_gateway', 'placement unavailable');
  }
  let agentIds: Set<string>;
  try {
    agentIds = new Set(await activeAgentIds(agents, userId));
  } catch (err) {
    return sendUpstreamError(res, err, 'registry_unavailable');
  }
  const secrets = rows
    .filter((r) => r.status === 'set')
    .map((r) => whereOfSecret(r, placement, agentIds));
  sendJson(res, HTTP_OK, { secrets });
}

/**
 * Read the caller's set secrets and computers placement in one user transaction.
 * @param client - a connection already scoped to the caller.
 * @param userId - the caller.
 * @returns the rows and the placement (null with no tenant).
 */
export async function readWhere(
  client: pg.PoolClient,
  userId: string,
): Promise<{ rows: UserSecretRow[]; placement: SecretsPlacement | null }> {
  return {
    rows: await listUserSecrets(client, userId, 'set'),
    placement: await secretsPlacement(client),
  };
}
