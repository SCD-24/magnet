import { useId, type MouseEvent, type ReactNode } from 'react';
import type { SharedComputerAgent, SharedComputerStatus } from '@magnet/api-contract';
import { formatHandle } from '../chat/handle';
import { SHARED_PATH } from '../files/useSharedRoute';
import { SettingRow } from '../settings/SettingRow';
import { SettingsSection } from '../settings/SettingsPage';

const NOT_CREATED_TEXT = 'Not created yet. It is created the first time an agent uses it.';
const NO_ROOT_TEXT = 'No agent has root on this computer.';
const ROOT_HELP =
  "Root is turned on or off per agent, with Allow root on the agent's Computer tab.";

const STATES: Record<string, { tone: string; text: string }> = {
  RUNNING: { tone: 'agent', text: 'Running' },
  STARTING: { tone: 'waking', text: 'Waking up' },
  PAUSED: { tone: 'asleep', text: 'Asleep' },
  HIBERNATED: { tone: 'asleep', text: 'Asleep' },
  ARCHIVED: { tone: 'asleep', text: 'Asleep' },
};
const OFFLINE = { tone: 'offline', text: 'Offline' };

export function Card({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <SettingsSection title={title} headingId={id}>
      {children}
    </SettingsSection>
  );
}

function StateLine({ state }: { state: string }) {
  const { tone, text } = STATES[state] ?? OFFLINE;
  return (
    <p className="computer-status" data-state={tone} role="status">
      <span className="computer-status-dot" aria-hidden="true" />
      <span>{text}</span>
    </p>
  );
}

export function StatusCard({
  status,
  children,
}: {
  status: SharedComputerStatus;
  children?: ReactNode;
}) {
  return (
    <Card title="Status">
      {status.exists ? (
        <div className="app-actions">
          <StateLine state={status.state} />
          {status.programs_running && <span className="system-badge">Programs running</span>}
        </div>
      ) : (
        <p className="system-description">{NOT_CREATED_TEXT}</p>
      )}
      {children}
    </Card>
  );
}

function handles(agents: SharedComputerAgent[]): string {
  return agents.map((agent) => formatHandle(agent.handle)).join(', ');
}

function RootLine({ rootAgents }: { rootAgents: SharedComputerAgent[] }) {
  const text =
    rootAgents.length > 0
      ? `Agents with root on this computer: ${handles(rootAgents)}`
      : NO_ROOT_TEXT;
  return <p className="system-text">{text}</p>;
}

export function AgentsCard({ status }: { status: SharedComputerStatus }) {
  return (
    <Card title="Agents using this computer">
      <ul>
        {status.agents.map((agent) => (
          <li key={agent.id}>{`${agent.name} (${formatHandle(agent.handle)})`}</li>
        ))}
      </ul>
      <RootLine rootAgents={status.root_agents} />
      <p className="system-description">{ROOT_HELP}</p>
    </Card>
  );
}

export function SharedFilesCard({ onOpen }: { onOpen: () => void }) {
  const open = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    onOpen();
  };
  return (
    <SettingRow label="Shared files" help="Files every agent can use are kept in Shared files.">
      <a href={SHARED_PATH} onClick={open}>
        Open Shared files
      </a>
    </SettingRow>
  );
}
