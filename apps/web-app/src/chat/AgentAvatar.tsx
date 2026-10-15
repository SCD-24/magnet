import { useState } from 'react';
import type { Agent } from '../api';
import { agentInitials, agentLogo } from './agentLogo';

/** Props of AgentAvatar. */
export interface AgentAvatarProps {
  agent: Pick<Agent, 'id' | 'handle'>;
}

function Initials({ handle }: { handle: string }) {
  return (
    <span className="agent-avatar agent-avatar-initials" aria-hidden="true">
      {agentInitials(handle)}
    </span>
  );
}

/**
 * Colored role mark for a known teammate, otherwise a stable neutral mark.
 * A failed image load shows initials instead; the handle text stays the name.
 * @param props - agent id and handle.
 * @returns the avatar.
 */
export function AgentAvatar({ agent }: AgentAvatarProps) {
  const [broken, setBroken] = useState(false);
  if (broken) return <Initials handle={agent.handle} />;
  return (
    <img
      className="agent-avatar"
      src={agentLogo(agent).src}
      alt=""
      onError={() => setBroken(true)}
    />
  );
}
