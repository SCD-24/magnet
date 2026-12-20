import type { Config } from './config.js';
import { MCP_CONNECTOR_ID } from './executor.js';
import type { Connector, ConnectorRegistry } from './executor.js';
export { MCP_CONNECTOR_ID } from './executor.js';
import { createHttpConnector } from './connectors/http.js';
import { createLinkedinJobsConnector } from './connectors/linkedin-jobs.js';
import { createMcpConnector } from './connectors/mcp.js';
import { createResolveLinkConnector } from './connectors/resolve-link.js';
import { createSecretsSendConnector } from './connectors/secrets-send.js';
import { createWebFetchConnector } from './connectors/web-fetch.js';
import { createWebSearchConnector } from './connectors/web-search.js';
import { createBraveProvider } from './connectors/search/brave.js';

export const WEB_FETCH_TOOL_ID = 'web_fetch';
export const WEB_SEARCH_TOOL_ID = 'web_search';
export const RESOLVE_LINK_TOOL_ID = 'resolve_link';
export const LINKEDIN_JOBS_TOOL_ID = 'linkedin_jobs';
export const SECRETS_TOOL_ID = 'secrets';

export function defaultRegistry(
  config: Pick<Config, 'HTTP_TOOL_IDS' | 'WEB_SEARCH_PROVIDER' | 'EGRESS_UPSTREAM_TIMEOUT_MS'>,
): ConnectorRegistry {
  const http: Connector = createHttpConnector();
  const registry = new Map<string, Connector>(config.HTTP_TOOL_IDS.map((id) => [id, http]));
  const proxyTimeoutMs = config.EGRESS_UPSTREAM_TIMEOUT_MS;
  registry.set(
    WEB_FETCH_TOOL_ID,
    createWebFetchConnector(proxyTimeoutMs === undefined ? {} : { proxyTimeoutMs }),
  );
  registry.set(
    RESOLVE_LINK_TOOL_ID,
    createResolveLinkConnector(proxyTimeoutMs === undefined ? {} : { proxyTimeoutMs }),
  );
  registry.set(
    LINKEDIN_JOBS_TOOL_ID,
    createLinkedinJobsConnector(proxyTimeoutMs === undefined ? {} : { proxyTimeoutMs }),
  );
  registry.set(SECRETS_TOOL_ID, createSecretsSendConnector());
  registry.set(MCP_CONNECTOR_ID, createMcpConnector());
  if (config.WEB_SEARCH_PROVIDER === 'brave') {
    registry.set(WEB_SEARCH_TOOL_ID, createWebSearchConnector(createBraveProvider()));
  }
  return registry;
}
