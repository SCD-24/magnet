import type { Agent, Api } from '../api';
import { useSettingsOpener } from '../settingsOpener';
import { ProviderAction } from './EffectiveModelSection';
import { useLoad } from './useLoad';

/** Props of WebSearchNotice. */
export interface WebSearchNoticeProps {
  api: Pick<Api, 'getAgentTools' | 'listModelProviders'>;
  agent: Pick<Agent, 'id' | 'version'>;
  onUnauthorized: () => void;
  /** Opens Settings in the app; without it the action is a plain `/settings#web-search` link. */
  onOpenSettings?: (() => void) | undefined;
}

/** Tool id of web search in an agent's tool list. */
const WEB_SEARCH_TOOL_ID = 'web_search';
const WEB_SEARCH_HREF = '/settings#web-search';
/** The Settings row the Add key action opens. */
const WEB_SEARCH_TARGET = { tab: 'account', row: 'web-search' } as const;

/** True when the agent can use web search but the user stored no key for it. */
async function needsKey(api: WebSearchNoticeProps['api'], agentId: string): Promise<boolean> {
  const [tools, providers] = await Promise.all([
    api.getAgentTools(agentId),
    api.listModelProviders(),
  ]);
  const enabled = tools.tools.some(
    (t) => t.tool_id === WEB_SEARCH_TOOL_ID && t.available !== false,
  );
  const search = providers.webSearch;
  return enabled && search?.available === true && !search.connected;
}

/**
 * Tools of the agent: says Web search is off, with an Add key link to Settings, when the agent
 * has web search but the user has no key. Shows nothing otherwise, and nothing when the check
 * fails (the notice is a hint, not a state the user must fix).
 * @param props - backend, the agent, unauthorized handler and optional settings opener.
 * @returns the section, or null.
 */
export function WebSearchNotice({
  api,
  agent,
  onUnauthorized,
  onOpenSettings,
}: WebSearchNoticeProps) {
  const key = `${agent.id}|${agent.version}`;
  const openAt = useSettingsOpener();
  const load = useLoad(() => needsKey(api, agent.id), key, onUnauthorized);
  if (load.data !== true) return null;
  return (
    <section className="settings-section overview-section" aria-labelledby="web-search-notice">
      <h3 id="web-search-notice">Web search</h3>
      <div className="overview-warning">
        <p>Web search is off. Add your Brave Search key so this agent can search the web.</p>
        <ProviderAction
          label="Add key"
          href={WEB_SEARCH_HREF}
          onOpenSettings={openAt ? () => openAt(WEB_SEARCH_TARGET) : onOpenSettings}
        />
      </div>
    </section>
  );
}
