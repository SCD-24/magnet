import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type {
  ConnectListedRequest,
  ListListedConnectorsRequest,
  ListListedConnectorsResponseSchema,
  ListedConnectorSchema,
  McpServerSchema,
} from '@magnet/guard-proto';
import { requireCaller } from '@magnet/service-kit';
import type pg from 'pg';
import { requireUserId } from './admin-common.js';
import type { Req } from './admin-common.js';
import { assertBindable } from './connections-admin.js';
import type { ListedConnector } from './listed-connectors.js';
import { pinServer } from './mcp-admin.js';
import { schemaHash } from './mcp-introspector.js';
import type { McpToolInfo } from './mcp-introspector.js';
import { CALLERS } from './mcp-preview.js';
import type { ToolRiskLogger } from './tool-risk.js';

const CONNECTION_HANDLE_PREFIX = 'conn.';

type ConnectorInit = MessageInitShape<typeof ListedConnectorSchema>;

function toConnector(c: ListedConnector): ConnectorInit {
  return {
    id: c.id,
    name: c.name,
    toolPrefix: c.toolPrefix,
    endpoint: c.endpoint,
    readScopes: c.auth.readScopes,
    writeScopes: c.auth.writeScopes,
    tools: c.tools.map((t) => ({ ...t })),
  };
}

export function pinnedTools(c: ListedConnector): McpToolInfo[] {
  return c.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: {} }));
}

export function riskClassesOf(c: ListedConnector): Record<string, string> {
  return Object.fromEntries(c.tools.map((t) => [t.name, t.riskClass]));
}

function createList(connectors: readonly ListedConnector[]) {
  return (
    req: Req<ListListedConnectorsRequest>,
    ctx: HandlerContext,
  ): MessageInitShape<typeof ListListedConnectorsResponseSchema> => {
    requireCaller(ctx, CALLERS);
    requireUserId(req.userId);
    return { connectors: connectors.map(toConnector) };
  };
}

async function connect(
  pool: pg.Pool,
  connector: ListedConnector,
  req: Req<ConnectListedRequest>,
): Promise<MessageInitShape<typeof McpServerSchema>> {
  const credentialHandle = `${CONNECTION_HANDLE_PREFIX}${req.connectionId}`;
  await assertBindable(pool, { userId: req.userId, credentialHandle });
  const tools = pinnedTools(connector);
  const hash = schemaHash(tools);
  const pinReq = {
    userId: req.userId,
    url: connector.endpoint,
    authMethod: connector.auth.type,
    credentialHandle,
    riskClasses: riskClassesOf(connector),
    expectedSchemaHash: hash,
    prefix: connector.toolPrefix,
  };
  return pinServer(pool, pinReq, tools, hash, { id: connector.id, revision: hash });
}

function createConnect(
  pool: pg.Pool,
  logger: ToolRiskLogger,
  connectors: readonly ListedConnector[],
) {
  const byId = new Map(connectors.map((c) => [c.id, c]));
  return async (
    req: Req<ConnectListedRequest>,
    ctx: HandlerContext,
  ): Promise<MessageInitShape<typeof McpServerSchema>> => {
    requireCaller(ctx, CALLERS);
    requireUserId(req.userId);
    const connector = byId.get(req.listedId);
    if (connector === undefined) throw new ConnectError('unknown listed connector', Code.NotFound);
    const server = await connect(pool, connector, req);
    logger.info({ serverId: server.id, listedId: connector.id }, 'listed connector pinned');
    return server;
  };
}

export function createListedAdmin(
  pool: pg.Pool,
  logger: ToolRiskLogger,
  connectors: readonly ListedConnector[],
) {
  return {
    listListedConnectors: createList(connectors),
    connectListed: createConnect(pool, logger, connectors),
  };
}
