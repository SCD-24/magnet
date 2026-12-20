import type { Agent, Api } from '../api';
import { useSettingsOpener } from '../settingsOpener';
import { ProviderAction } from './EffectiveModelSection';
import { useLoad } from './useLoad';

export interface WebSearchNoticeProps {
  api: Pick<Api, 'getAgentTools' | 'listModelProviders'>;
  agent: Pick<Agent, 'id' | 'version'>;
  onUnauthorized: () => void;
  onOpenSettings?: (() => void) | undefined;
}

const WEB_SEARCH_TOOL_ID = 'web_search';
const WEB_SEARCH_HREF = '/settings#web-search';
const WEB_SEARCH_TARGET = { tab: 'account', row: 'web-search' } as const;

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
