import { ConnectionItem, type ConnectorListItem } from '@magnet/api-contract';
import { z } from 'zod';
import type { AgentsApi } from '../agentsApi';
import type { ConnectionsApi } from '../connections/connectionsApi';

/** The connections client calls the section reads with. */
export type AgentConnectionsReads = Pick<
  ConnectionsApi,
  'listConnections' | 'listConnectors' | 'getAgentToolPermissions'
>;

/** The agent allowlist call the section reads with. */
export type AgentToolsRead = Pick<AgentsApi, 'getAgentTools'>;

const LeanItem = ConnectionItem.omit({ pending_changes: true, paused_tools: true });

/** Drops the two change counts from a raw item; any other key is left for the strict parse. */
function withoutCounts(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const rest = { ...(raw as Record<string, unknown>) };
  delete rest.pending_changes;
  delete rest.paused_tools;
  return rest;
}

/**
 * The list item without the change counts, as `GET /v1/connections?counts=0` answers it. A server
 * that ignores `counts=0` still sends the counts: they are dropped, every other unknown key is refused.
 */
const LeanConnection = z.preprocess(withoutCounts, LeanItem);
/** Inferred type of {@link LeanConnection}. */
export type LeanConnection = z.infer<typeof LeanItem>;

/** One of the user's connections and what the agent holds from it. */
export interface ConnectionRow {
  connection: LeanConnection;
  /** Names of the tools of the connection's server. */
  tools: string[];
  /** The agent has tools of this connection on its allowlist. */
  granted: boolean;
  /** Some granted action is not a read. */
  write: boolean;
}

/** Whether a risk class lets the agent change data; an unknown class counts as a change. */
function changesData(riskClass: string): boolean {
  return riskClass !== 'read';
}

async function anyWrite(
  api: AgentConnectionsReads,
  agentId: string,
  toolIds: string[],
): Promise<boolean> {
  const all = await Promise.all(toolIds.map((id) => api.getAgentToolPermissions(agentId, id)));
  return all.some((tool) => tool.actions.some((a) => changesData(a.riskClass)));
}

async function rowOf(
  api: AgentConnectionsReads,
  agentId: string,
  connection: LeanConnection,
  connector: ConnectorListItem | undefined,
  allowed: string[],
): Promise<ConnectionRow> {
  const tools = connector?.tools ?? [];
  const held = tools.filter((t) => allowed.includes(t.id)).map((t) => t.id);
  const write = held.length > 0 && (await anyWrite(api, agentId, held));
  return { connection, tools: tools.map((t) => t.name), granted: held.length > 0, write };
}

/**
 * Reads the agent's connections: each active connection with a server, its tool names, whether the
 * agent holds any of those tools, and whether a held action can change data.
 * @param api - the connections client.
 * @param tools - the client that reads the agent's allowlist.
 * @param agentId - the agent.
 * @returns one row per connection.
 */
export async function loadConnectionRows(
  api: AgentConnectionsReads,
  tools: AgentToolsRead,
  agentId: string,
): Promise<ConnectionRow[]> {
  const [listed, connectors, granted] = await Promise.all([
    api.listConnections({ counts: false }),
    api.listConnectors(),
    tools.getAgentTools(agentId),
  ]);
  const allowed = granted.tools.filter((t) => t.available !== false).map((t) => t.tool_id);
  const connections = LeanConnection.array().parse(listed);
  const usable = connections.filter((c) => c.status === 'active' && c.mcp_server_id !== null);
  return Promise.all(
    usable.map((c) =>
      rowOf(
        api,
        agentId,
        c,
        connectors.find((s) => s.id === c.mcp_server_id),
        allowed,
      ),
    ),
  );
}
