import { useAgentOpener, useCurrentAgentId } from '../agentOpener';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';

const UNKNOWN_AGENT = 'an agent';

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
