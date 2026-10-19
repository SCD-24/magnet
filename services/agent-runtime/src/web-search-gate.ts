import type { AgentTool } from '@magnet/runtime-contracts';
import type { CapLogger } from './agent-message-dropped.js';

/** Dependencies of the web_search gate. */
export interface WebSearchDeps {
  /** WEB_SEARCH_PROVIDER; `web_search@*` tools are not offered when unset. */
  webSearchProvider?: string;
  /**
   * Model gateway ProviderConnections client (MODEL_GATEWAY_URL); unset means the web-search key
   * cannot be checked, so `web_search@*` tools are not offered.
   */
  providerConnections?: {
    hasCredentials(req: { userId: string; handles: string[] }): Promise<{ present: string[] }>;
  };
  /** Receives web_search.disabled warnings. */
  logger?: CapLogger;
}

/** Tool references that need the provider and the user's web-search key. */
const WEB_SEARCH_TOOL_PREFIX = 'web_search@';
/** Credential handle of the user's web-search API key. */
const WEB_SEARCH_HANDLE = 'web-search';

type DisabledReason = 'no_provider' | 'credential_check_unavailable' | 'no_credential';

/** Why web_search is not offered to this user; undefined when it is. Never throws. */
async function disabledReason(
  deps: WebSearchDeps,
  userId: string,
): Promise<DisabledReason | undefined> {
  if (deps.webSearchProvider === undefined || deps.webSearchProvider === '') return 'no_provider';
  if (deps.providerConnections === undefined) return 'credential_check_unavailable';
  try {
    const { present } = await deps.providerConnections.hasCredentials({
      userId,
      handles: [WEB_SEARCH_HANDLE],
    });
    return present.includes(WEB_SEARCH_HANDLE) ? undefined : 'no_credential';
  } catch {
    return 'credential_check_unavailable';
  }
}

/**
 * Drops web_search tools unless the provider is set and the user stored a web-search key (checked
 * only when the tools include web_search); warns once per task with the reason. web_fetch stays.
 */
export async function withoutDisabledWebSearch(
  deps: WebSearchDeps,
  tools: AgentTool[],
  req: { userId: string; agentId: string },
): Promise<AgentTool[]> {
  if (!tools.some((t) => t.toolRef.startsWith(WEB_SEARCH_TOOL_PREFIX))) return tools;
  const reason = await disabledReason(deps, req.userId);
  if (reason === undefined) return tools;
  const kept = tools.filter((t) => !t.toolRef.startsWith(WEB_SEARCH_TOOL_PREFIX));
  deps.logger?.warn(
    {
      event: 'web_search.disabled',
      agentId: req.agentId,
      filtered: tools.length - kept.length,
      reason,
    },
    `web_search tools not offered: ${reason}`,
  );
  return kept;
}
