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
const AGENT_PAGE = 100;
const REGISTRY_TIMEOUT_MS = 4000;

export type WhereState = 'attached' | 'withheld_shared_computer' | 'needs_window';

export interface WhereComputer {
  kind: 'shared' | 'own';
  id: string;
  agentIds: string[];
  state: WhereState;
  rootNow: boolean;
  rootBefore: boolean;
}

export interface SecretWhereAnswer {
  id: string;
  secretState: 'ok' | 'no_agents_ticked';
  computers: WhereComputer[];
}

function sharedState(): WhereState {
  return 'needs_window';
}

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

export function whereOfSecret(
  row: UserSecretRow,
  placement: SecretsPlacement,
  active: ReadonlySet<string>,
): SecretWhereAnswer {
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

export async function sendWhere(
  res: ServerResponse,
  read: () => Promise<{ rows: UserSecretRow[]; placement: SecretsPlacement | null }>,
  agents: Client<typeof Agents>,
  userId: string,
): Promise<void> {
  const { rows, placement } = await read();
  if (placement === null) {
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

export async function readWhere(
  client: pg.PoolClient,
  userId: string,
): Promise<{ rows: UserSecretRow[]; placement: SecretsPlacement | null }> {
  return {
    rows: await listUserSecrets(client, userId, 'set'),
    placement: await secretsPlacement(client),
  };
}
