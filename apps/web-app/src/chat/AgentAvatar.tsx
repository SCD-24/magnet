import type { Agent } from '../api';
import { AgentMark, type AgentMarkState } from './AgentMark';
import { agentLogo } from './agentLogo';

export interface AgentAvatarProps {
  agent: Pick<Agent, 'id' | 'handle'>;
  state?: AgentMarkState;
}

export function AgentAvatar({ agent, state }: AgentAvatarProps) {
  return <AgentMark variant={agentLogo(agent).variant} state={state} seedKey={agent.id} />;
}
