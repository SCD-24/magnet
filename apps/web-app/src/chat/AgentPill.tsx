import { useAgentOpener, useCurrentAgentId } from '../agentOpener';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';

/** Shown instead of a pill when the id is not one of the user's agents (same wording as the card). */
const UNKNOWN_AGENT = 'an agent';

/**
 * A link to another agent inside a reply: avatar and current handle, opening that agent's chat.
 * A pill to the agent whose chat is open is marked aria-current, as in the rail. The link text the
 * agent wrote is never shown. An id that is not one of the user's agents, or an
 * agent list that has not loaded, renders as plain text and reveals nothing.
 * @param props - the agent id from the link.
 * @returns the pill, or plain text.
 */
export function AgentPill({ agentId }: { agentId: string }) {
  const opener = useAgentOpener();
  const currentId = useCurrentAgentId();
  const active = opener?.agents.find((agent) => agent.id === agentId);
  const archived = active ? undefined : opener?.archivedAgents.find((a) => a.id === agentId);
  const agent = active ?? archived;
  if (!opener || !agent) return <>{UNKNOWN_AGENT}</>;
  const handle = formatHandle(agent.handle);
  const name = 'Open chat with ' + handle + (archived ? ' (archived)' : '');
  return (
    <button
      type="button"
      className="agent-pill"
      title={handle}
      aria-label={name}
      aria-current={agentId === currentId ? 'true' : undefined}
      onClick={() => opener.open(agent.id)}
    >
      <AgentAvatar agent={agent} />
      <span className="agent-pill-handle">{handle}</span>
      {archived && <span className="agent-pill-state">Archived</span>}
    </button>
  );
}
