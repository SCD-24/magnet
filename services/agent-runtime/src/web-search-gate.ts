import type { AgentTool } from '@magnet/runtime-contracts';
import type { CapLogger } from './agent-message-dropped.js';

export interface WebSearchDeps {
  webSearchProvider?: string;
  providerConnections?: {
    hasCredentials(req: { userId: string; handles: string[] }): Promise<{ present: string[] }>;
  };
  logger?: CapLogger;
}

const WEB_SEARCH_TOOL_PREFIX = 'web_search@';
const WEB_SEARCH_HANDLE = 'web-search';

type DisabledReason = 'no_provider' | 'credential_check_unavailable' | 'no_credential';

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

export interface WebSearchGateResult {
  tools: AgentTool[];
  needsKey: boolean;
  unavailable: boolean;
}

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
