import type { Agent } from '../api';
import { AgentMark, type AgentMarkState } from './AgentMark';
import { agentLogo } from './agentLogo';

/** Props of AgentAvatar. */
export interface AgentAvatarProps {
  agent: Pick<Agent, 'id' | 'handle'>;
  /** What the agent is doing. Without it the mark is still. */
  state?: AgentMarkState;
}

/**
 * Colored role mark for a known teammate, otherwise a stable neutral mark.
 * Drawn inline, so it cannot fail to load; the handle text stays the name.
 * With a state the mark moves (see avatar/useMarkPose.ts), seeded by the agent id so one agent
 * moves the same way everywhere; reduced motion keeps it still.
 * @param props - agent id and handle, optional state.
 * @returns the avatar.
 */
export function AgentAvatar({ agent, state }: AgentAvatarProps) {
  return <AgentMark variant={agentLogo(agent).variant} state={state} seedKey={agent.id} />;
}
