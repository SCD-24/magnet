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

/** The tools to offer, and whether web_search was dropped only because the user has no key. */
export interface WebSearchGateResult {
  tools: AgentTool[];
  /**
   * True when the agent has web_search, the deployment supports it, and only the user's key is
   * missing, so the model should tell the user to add one. Never set for no_provider.
   */
  needsKey: boolean;
  /**
   * True when the agent has web_search and the deployment supports it, but the key check could not
   * run (the credential service is not configured or failed), so the model should say it cannot
   * search right now instead of skipping silently. Never set for no_provider or no_credential.
   */
  unavailable: boolean;
}

/**
 * Drops web_search tools unless the provider is set and the user stored a web-search key (checked
 * only when the tools include web_search); warns once per task with the reason. web_fetch stays.
 * `needsKey` is set only for a missing key and `unavailable` only when the key check failed, so a
 * deployment without a provider stays silent.
 */
export async function withoutDisabledWebSearch(
  deps: WebSearchDeps,
  tools: AgentTool[],
  req: { userId: string; agentId: string },
): Promise<WebSearchGateResult> {
  const offered = { tools, needsKey: false, unavailable: false };
  if (!tools.some((t) => t.toolRef.startsWith(WEB_SEARCH_TOOL_PREFIX))) return offered;
  const reason = await disabledReason(deps, req.userId);
  if (reason === undefined) return offered;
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
  return {
    tools: kept,
    needsKey: reason === 'no_credential',
    unavailable: reason === 'credential_check_unavailable',
  };
}
