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

/** Credential handle prefix binding a server to a connection: `conn.<connection id>`. */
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

/** The reviewed tools as pinned: release data carries no input schema, so an empty one is pinned. */
export function pinnedTools(c: ListedConnector): McpToolInfo[] {
  return c.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: {} }));
}

/** The connector's risk class per tool name. */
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

/** Pin the connector's reviewed tools on a new server bound to the user's connection. */
async function connect(
  pool: pg.Pool,
  connector: ListedConnector,
  req: Req<ConnectListedRequest>,
): Promise<MessageInitShape<typeof McpServerSchema>> {
  const credentialHandle = `${CONNECTION_HANDLE_PREFIX}${req.connectionId}`;
  // Checked before any write and again under a row lock when the server is bound.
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

/**
 * Build the listed-connector half of the ToolAdmin service (caller platform-api):
 * ListListedConnectors returns the loaded connectors; ConnectListed pins one connector's reviewed
 * tools for one of the user's own connections, with no introspection.
 * @param pool - pg pool; every query runs under RLS for the acting user.
 * @param logger - structured logger; ids only.
 * @param connectors - the connectors loaded at start (release data plus operator entries).
 */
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
