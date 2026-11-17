import { useState } from 'react';
import { SettingsPage } from '../settings/SettingsPage';
import type { AgentTemplatesApi } from './agentTemplatesApi';
import { DefinitionsSection } from './DefinitionsSection';
import { SettingsTabs } from '../settings/SettingsTabs';
import { YourAgentsSection, type YourAgentsSectionProps } from './YourAgentsSection';

type AgentsTab = 'agents' | 'templates';
const TABS: ReadonlyArray<{ id: AgentsTab; label: string }> = [
  { id: 'agents', label: 'Your agents' },
  { id: 'templates', label: 'Templates' },
];

/** Props of AgentsPage. */
export interface AgentsPageProps extends YourAgentsSectionProps {
  /** The agent definitions client. */
  templates: AgentTemplatesApi;
  /** Opens the New agent modal with a definition picked. */
  onCreateFrom: (key: string) => void;
}

type PanelProps = Pick<AgentsPageProps, 'templates' | 'onCreateFrom' | 'onUnauthorized' | 'api'>;

function TemplatesPanel({ templates, onCreateFrom, onUnauthorized, api }: PanelProps) {
  return (
    <DefinitionsSection
      api={templates}
      onUnauthorized={onUnauthorized}
      onCreateFrom={onCreateFrom}
      listSetups={() => api.listSetups()}
    />
  );
}

/**
 * Full-page Agents view: the user's agents (open, remove, new) and their templates.
 * @param props - the clients, the agents, the session callbacks and the back handler.
 * @returns the page.
 */
export function AgentsPage({ templates, onCreateFrom, ...agents }: AgentsPageProps) {
  const [tab, setTab] = useState<AgentsTab>('agents');
  return (
    <SettingsPage
      width="list"
      title="Agents"
      description="Your agents, and the definitions new agents start from."
    >
      <SettingsTabs
        tabs={TABS}
        active={tab}
        onSelect={setTab}
        panels={{
          agents: <YourAgentsSection {...agents} />,
          templates: (
            <TemplatesPanel
              {...{ templates, onCreateFrom, api: agents.api }}
              onUnauthorized={agents.onUnauthorized}
            />
          ),
        }}
      />
    </SettingsPage>
  );
}
