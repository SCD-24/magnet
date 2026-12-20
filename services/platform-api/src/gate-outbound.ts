import type { ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { AgentAdmin, Agents, ToolAdmin } from '@magnet/guard-proto';
import { sendError, sendJson } from '@magnet/service-kit';
import { specTools } from './agent-tools.js';
import { sendUpstreamError } from './upstream-errors.js';

export interface GateOutboundDeps {
  agents: Client<typeof Agents>;
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
}

export interface OutboundTool {
  toolId: string;
  name: string;
  connector: boolean;
  hosts: string[];
  anySite: boolean;
}

const HTTP_OK = 200;
const HTTP_UNAVAILABLE = 503;
const AGENT_PAGE = 100;
const BUILTIN = 'builtin';
const TOOL_REVOKED = 'revoked';
const INTERNAL_PREFIX = 'internal:';
const ANY_HOST = '*';
const VM_TOOL_ID = 'computer';

interface CatalogueTool {
  kind: string;
  name: string;
  status: string;
  schemaJson: Uint8Array;
}

function allowedDomains(schemaJson: Uint8Array): string[] {
  try {
    const schema = JSON.parse(new TextDecoder().decode(schemaJson)) as {
      allowed_domains?: unknown;
    };
    const raw = schema.allowed_domains;
    return Array.isArray(raw) ? raw.filter((d): d is string => typeof d === 'string') : [];
  } catch {
    return [];
  }
}

export function classifyTool(toolId: string, tool: CatalogueTool): OutboundTool | undefined {
  if (tool.status === TOOL_REVOKED) return undefined;
  const outside = allowedDomains(tool.schemaJson).filter((d) => !d.startsWith(INTERNAL_PREFIX));
  const connector = tool.kind !== BUILTIN;
  const vm = toolId === VM_TOOL_ID;
  if (outside.length === 0 && !connector && !vm) return undefined;
  const hosts = outside.filter((d) => !d.includes(ANY_HOST));
  return {
    toolId,
    name: tool.name,
    connector,
    hosts,
    anySite: hosts.length < outside.length || hosts.length === 0,
  };
}

type ToolLookup = (toolId: string, version: number) => Promise<OutboundTool | undefined>;

function toolLookup(tools: Client<typeof ToolAdmin>, userId: string): ToolLookup {
  const seen = new Map<string, Promise<OutboundTool | undefined>>();
  const read = async (toolId: string, version: number): Promise<OutboundTool | undefined> => {
    try {
      return classifyTool(toolId, await tools.getTool({ userId, toolId, version }));
    } catch (err) {
      if (err instanceof ConnectError && err.code === Code.NotFound) return undefined;
      throw err;
    }
  };
  return (toolId, version) => {
    const key = `${toolId}@${String(version)}`;
    const known = seen.get(key) ?? read(toolId, version);
    seen.set(key, known);
    return known;
  };
}

async function agentTools(
  admin: Client<typeof AgentAdmin>,
  lookup: ToolLookup,
  userId: string,
  agentId: string,
): Promise<OutboundTool[]> {
  let specJson: Uint8Array;
  try {
    ({ specJson } = await admin.getDefinition({ userId, agentId, version: 0 }));
  } catch (err) {
    if (err instanceof ConnectError && err.code === Code.NotFound) return [];
    throw err;
  }
  const spec = specTools.parse(JSON.parse(new TextDecoder().decode(specJson)));
  const found = await Promise.all(spec.tools.map((t) => lookup(t.tool_id, t.version)));
  return found.filter((t): t is OutboundTool => t !== undefined);
}

async function allAgents(
  agents: Client<typeof Agents>,
  userId: string,
): Promise<{ id: string; handle: string }[]> {
  const out: { id: string; handle: string }[] = [];
  let pageToken = '';
  do {
    const page = await agents.listAgents({ userId, pageSize: AGENT_PAGE, pageToken });
    out.push(...page.agents);
    pageToken = page.nextPageToken;
  } while (pageToken !== '');
  return out;
}

export async function listOutbound(
  deps: GateOutboundDeps,
  userId: string,
  res: ServerResponse,
): Promise<void> {
  const { agentAdmin, toolAdmin } = deps;
  if (agentAdmin === undefined || toolAdmin === undefined) {
    return sendError(res, HTTP_UNAVAILABLE, 'tool_admin_unavailable', 'tool admin unavailable');
  }
  try {
    const lookup = toolLookup(toolAdmin, userId);
    const listed = await allAgents(deps.agents, userId);
    const rows = await Promise.all(
      listed.map(async ({ id, handle }) => ({
        agentId: id,
        handle,
        tools: await agentTools(agentAdmin, lookup, userId, id),
      })),
    );
    sendJson(res, HTTP_OK, { agents: rows.filter((row) => row.tools.length > 0) });
  } catch (err) {
    sendUpstreamError(res, err, 'registry_unavailable');
  }
}
