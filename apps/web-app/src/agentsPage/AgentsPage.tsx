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

export interface AgentsPageProps extends YourAgentsSectionProps {
  templates: AgentTemplatesApi;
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
