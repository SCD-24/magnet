import { useEffect, useRef } from 'react';
import type { AgentTemplatesApi } from './agentTemplatesApi';
import { DefinitionsSection } from './DefinitionsSection';
import { YourAgentsSection, type YourAgentsSectionProps } from './YourAgentsSection';

/** Props of AgentsPage. */
export interface AgentsPageProps extends YourAgentsSectionProps {
  /** The agent definitions client. */
  templates: AgentTemplatesApi;
  /** Opens the New agent modal with a definition picked. */
  onCreateFrom: (key: string) => void;
  /** Leaves the page; shown as a back button when given. */
  onBack?: () => void;
}

/** Title row; the title takes focus when the page opens. */
function Header({ onBack }: { onBack?: () => void }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <header className="files-header">
      {onBack && (
        <button type="button" className="button button-sm" onClick={onBack}>
          Back to chat
        </button>
      )}
      <h1 ref={title} tabIndex={-1} className="files-title">
        Agents
      </h1>
    </header>
  );
}

/**
 * Full-page Agents view: the user's agents (open, remove, new) and their agent definitions.
 * @param props - the clients, the agents, the session callbacks and the back handler.
 * @returns the page.
 */
export function AgentsPage({ templates, onCreateFrom, onBack, ...agents }: AgentsPageProps) {
  return (
    <div className="files-view system-view">
      <div className="system-column">
        <Header onBack={onBack} />
        <YourAgentsSection {...agents} />
        <DefinitionsSection
          api={templates}
          onUnauthorized={agents.onUnauthorized}
          onCreateFrom={onCreateFrom}
        />
      </div>
    </div>
  );
}
