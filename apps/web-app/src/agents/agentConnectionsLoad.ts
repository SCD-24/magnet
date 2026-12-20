import { ConnectionItem, type ConnectorListItem } from '@magnet/api-contract';
import { z } from 'zod';
import type { AgentsApi } from '../agentsApi';
import type { ConnectionsApi } from '../connections/connectionsApi';

export type AgentConnectionsReads = Pick<
  ConnectionsApi,
  'listConnections' | 'listConnectors' | 'getAgentToolPermissions'
>;

export type AgentToolsRead = Pick<AgentsApi, 'getAgentTools'>;

const LeanItem = ConnectionItem.omit({ pending_changes: true, paused_tools: true });

function withoutCounts(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const rest = { ...(raw as Record<string, unknown>) };
  delete rest.pending_changes;
  delete rest.paused_tools;
  return rest;
}

const LeanConnection = z.preprocess(withoutCounts, LeanItem);
export type LeanConnection = z.infer<typeof LeanItem>;

export interface ConnectionRow {
  connection: LeanConnection;
  tools: string[];
  granted: boolean;
  write: boolean;
}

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
