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

/** Tool id served by the web_fetch connector. */
export const WEB_FETCH_TOOL_ID = 'web_fetch';
/** Tool id served by the web_search connector. */
export const WEB_SEARCH_TOOL_ID = 'web_search';
/** Tool id served by the resolve_link connector. */
export const RESOLVE_LINK_TOOL_ID = 'resolve_link';
/** Tool id served by the linkedin_jobs connector. */
export const LINKEDIN_JOBS_TOOL_ID = 'linkedin_jobs';
/** Tool id served by the secrets send connector (only its `send` action is dispatched here). */
export const SECRETS_TOOL_ID = 'secrets';

/**
 * Build the connector registry keyed by tool id: the HTTP connector for each HTTP_TOOL_IDS entry,
 * `web_fetch` always (its deadline derived from EGRESS_UPSTREAM_TIMEOUT_MS), `secrets` (send)
 * always, the MCP connector always under MCP_CONNECTOR_ID, and `web_search` only when
 * WEB_SEARCH_PROVIDER is set.
 * @param config - parsed service configuration.
 * @returns the registry.
 */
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
