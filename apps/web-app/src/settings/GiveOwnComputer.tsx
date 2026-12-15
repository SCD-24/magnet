import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { Agent } from '../api';
import { secretAgentName } from '../chat/secretRequests';

/** Props of GiveOwnComputer. */
export interface GiveOwnComputerProps {
  secretName: string;
  /** The checked agents on the shared computer line; at least one. */
  agentIds: string[];
  agents: Agent[];
  /** Opens that agent's Computer tab. It saves nothing. */
  onGive: (agentId: string) => void;
}

const CHOOSE = 'Choose "Its own computer", then Save.';

function Suffix({ name }: { name: string }) {
  return <span className="visually-hidden"> to use {name}</span>;
}

function Note({ agent }: { agent: string }) {
  return (
    <p className="settings-help where-note">
      {CHOOSE} Takes effect the next time {agent}&apos;s computer wakes up.
    </p>
  );
}

function OneAgent({ secretName, agentIds, agents, onGive }: GiveOwnComputerProps) {
  const id = agentIds[0] ?? '';
  const who = secretAgentName(agents, id);
  return (
    <div className="where-give">
      <button type="button" className="button button-sm" onClick={() => onGive(id)}>
        Give {who} its own computer
        <Suffix name={secretName} />
      </button>
      <Note agent={who} />
    </div>
  );
}

/** Escape closes the list and gives focus back to the disclosure button. */
function useEscape(open: boolean, close: () => void) {
  const button = useRef<HTMLButtonElement>(null);
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !open) return;
    event.stopPropagation();
    close();
    button.current?.focus();
  };
  return { button, onKeyDown };
}

function AgentButtons({
  secretName,
  agentIds,
  agents,
  onGive,
  id,
  open,
}: GiveOwnComputerProps & { id: string; open: boolean }) {
  return (
    <ul id={id} className="where-lines" hidden={!open}>
      {agentIds.map((agentId) => (
        <li key={agentId}>
          <button type="button" className="button button-sm" onClick={() => onGive(agentId)}>
            {secretAgentName(agents, agentId)}
            <Suffix name={secretName} />
          </button>
        </li>
      ))}
    </ul>
  );
}

function SeveralAgents(props: GiveOwnComputerProps) {
  const [open, setOpen] = useState(false);
  const listId = `give-${useId()}`;
  const { button, onKeyDown } = useEscape(open, () => setOpen(false));
  const key = props.agentIds.join(',');
  useEffect(() => setOpen(false), [key]);
  return (
    // The wrapper only catches Escape bubbling from its own buttons.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div className="where-give" onKeyDown={onKeyDown}>
      <button
        ref={button}
        type="button"
        className="button button-sm"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(!open)}
      >
        Give an agent its own computer
        <Suffix name={props.secretName} />
      </button>
      <AgentButtons {...props} id={listId} open={open} />
      <Note agent="that agent" />
    </div>
  );
}

/**
 * "Give this agent its own computer" on a shared-computer line: one button for one agent, a
 * disclosure list for several. It only opens the agent's Computer tab; nothing is saved here.
 * @param props - the secret's name, the checked agents on the line and the opener.
 * @returns the control.
 */
export function GiveOwnComputer(props: GiveOwnComputerProps) {
  if (props.agentIds.length === 0) return null;
  return props.agentIds.length === 1 ? <OneAgent {...props} /> : <SeveralAgents {...props} />;
}
