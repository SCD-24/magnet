import { createContext, useContext } from 'react';
import type { Agent } from './api';

export interface AgentOpener {
  agents: readonly Pick<Agent, 'id' | 'handle'>[];
  archivedAgents: readonly Pick<Agent, 'id' | 'handle'>[];
  open: (id: string) => void;
}

const AgentOpenerContext = createContext<AgentOpener | undefined>(undefined);

export const AgentOpenerProvider = AgentOpenerContext.Provider;

export function useAgentOpener(): AgentOpener | undefined {
  return useContext(AgentOpenerContext);
}

const CurrentAgentContext = createContext<string | undefined>(undefined);

export const CurrentAgentProvider = CurrentAgentContext.Provider;

export function useCurrentAgentId(): string | undefined {
  return useContext(CurrentAgentContext);
}

const AGENT_HREF = /^magnet:\/\/agent\/([0-9A-HJKMNP-TV-Z]{26})$/;

export function parseAgentHref(href: string): string | undefined {
  return AGENT_HREF.exec(href)?.[1];
}
