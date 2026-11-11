import { useId, type MouseEvent, type ReactNode } from 'react';
import type { SharedComputerAgent, SharedComputerStatus } from '@magnet/api-contract';
import { formatHandle } from '../chat/handle';
import { SHARED_PATH } from '../files/useSharedRoute';

const NOT_CREATED_TEXT = 'Not created yet. It is created the first time an agent uses it.';
const NO_AGENTS_TEXT = 'No agent uses this computer yet.';
const NO_ROOT_TEXT = 'No agent has root on this computer.';
const ROOT_HELP =
  "Root is turned on or off per agent, with Allow root on the agent's Computer tab.";

/** The VM states in the words the agent's Computer tab uses, with the tone of its status dot. */
const STATES: Record<string, { tone: string; text: string }> = {
  RUNNING: { tone: 'agent', text: 'Running' },
  STARTING: { tone: 'waking', text: 'Waking up' },
  PAUSED: { tone: 'asleep', text: 'Asleep' },
  HIBERNATED: { tone: 'asleep', text: 'Asleep' },
};
const OFFLINE = { tone: 'offline', text: 'Offline' };

/**
 * A titled card of the Computer page; its heading names the region.
 * @param props - the title and the content.
 * @returns the card.
 */
export function Card({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="system-card" aria-labelledby={id}>
      <h2 id={id} className="system-card-title">
        {title}
      </h2>
      {children}
    </section>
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

/**
 * The shared computer's state, or that it does not exist yet. Reading it never wakes the computer.
 * @param props - the status as last read.
 * @returns the Status card.
 */
export function StatusCard({ status }: { status: SharedComputerStatus }) {
  return (
    <Card title="Status">
      {status.exists ? (
        <StateLine state={status.state} />
      ) : (
        <p className="system-description">{NOT_CREATED_TEXT}</p>
      )}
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

/**
 * The agents on the shared computer, and read-only which of them have root (changed per agent).
 * @param props - the status as last read.
 * @returns the agents card.
 */
export function AgentsCard({ status }: { status: SharedComputerStatus }) {
  return (
    <Card title="Agents on this computer">
      {status.agents.length === 0 ? (
        <p className="system-description">{NO_AGENTS_TEXT}</p>
      ) : (
        <ul>
          {status.agents.map((agent) => (
            <li key={agent.id}>{`${agent.name} (${formatHandle(agent.handle)})`}</li>
          ))}
        </ul>
      )}
      <RootLine rootAgents={status.root_agents} />
      <p className="system-description">{ROOT_HELP}</p>
    </Card>
  );
}

/**
 * The link to the Shared files page, which opens in place of this one.
 * @param props - opens the Shared files page.
 * @returns the Shared files card.
 */
export function SharedFilesCard({ onOpen }: { onOpen: () => void }) {
  const open = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    onOpen();
  };
  return (
    <Card title="Shared files">
      <p className="system-description">Files every agent can use are kept in Shared files.</p>
      <p className="system-text">
        <a href={SHARED_PATH} onClick={open}>
          Open Shared files
        </a>
      </p>
    </Card>
  );
}
