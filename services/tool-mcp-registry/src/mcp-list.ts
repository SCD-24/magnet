import type { HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { withUserContext } from '@magnet/db';
import type {
  ListMcpServersRequest,
  ListMcpServersResponseSchema,
  McpServerToolSchema,
} from '@magnet/guard-proto';
import { requireCaller } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import { requireUserId } from './admin-common.js';
import type { Req, ToolVersionRow } from './admin-common.js';
import { CALLERS, invalid } from './mcp-preview.js';
import { listServers } from './mcp-store.js';

type ListInit = MessageInitShape<typeof ListMcpServersResponseSchema>;
type ToolInit = MessageInitShape<typeof McpServerToolSchema>;

const CALL_ACTION = 'call';

/** Class of the 'call' action, else of the first action; '' when there is none. */
function riskClassOf(raw: unknown): string {
  const classes = z.record(z.string(), z.string()).safeParse(raw);
  if (!classes.success) return '';
  return classes.data[CALL_ACTION] ?? Object.values(classes.data)[0] ?? '';
}

function toolOf(row: ToolVersionRow): ToolInit {
  return {
    name: row.name ?? '',
    toolId: row.tool_id,
    version: row.version,
    description: row.description ?? '',
    riskClass: riskClassOf(row.risk_classes),
  };
}

/** List the caller-named user's own MCP servers (not revoked) with their latest tool versions. */
export function createListMcpServers(pool: pg.Pool) {
  return async (req: Req<ListMcpServersRequest>, ctx: HandlerContext): Promise<ListInit> => {
    requireCaller(ctx, CALLERS);
    if (req.userId === '') throw invalid('user_id_required');
    requireUserId(req.userId);
    const servers = await withUserContext(pool, req.userId, (c) => listServers(c, req.userId));
    return {
      servers: servers.map((s) => ({
        id: s.id,
        name: s.name ?? '',
        url: s.url,
        prefix: s.prefix ?? '',
        credentialHandle: s.credential_handle ?? '',
        schemaHash: s.schema_hash ?? '',
        listedId: s.listed_id ?? '',
        tools: s.tools.map(toolOf),
      })),
    };
  };
}
