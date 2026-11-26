import { createContext, useContext } from 'react';
import type { Agent } from './api';

/** What a chat reply needs to turn an agent link into a pill: the user's agents and an opener. */
export interface AgentOpener {
  /** The user's active agents. */
  agents: readonly Pick<Agent, 'id' | 'handle'>[];
  /** The user's archived agents; their chats still open (to restore or delete them). */
  archivedAgents: readonly Pick<Agent, 'id' | 'handle'>[];
  /** Opens that agent's chat, leaving Settings if it is open. */
  open: (id: string) => void;
}

const AgentOpenerContext = createContext<AgentOpener | undefined>(undefined);

/** Supplies the agent list and opener to agent links deep in the tree (chat replies). */
export const AgentOpenerProvider = AgentOpenerContext.Provider;

/**
 * The agent opener, when the app provides one.
 * @returns the opener, or undefined outside the app or before the agent list has loaded.
 */
export function useAgentOpener(): AgentOpener | undefined {
  return useContext(AgentOpenerContext);
}

const AGENT_HREF = /^magnet:\/\/agent\/([0-9A-HJKMNP-TV-Z]{26})$/;

/**
 * The agent id in a `magnet://agent/<id>` link. Any other shape, including other `magnet://`
 * URLs, a lowercase id or extra path, query or fragment, is not an agent link.
 * @param href - a link target from an agent reply.
 * @returns the 26-character ULID, or undefined.
 */
export function parseAgentHref(href: string): string | undefined {
  return AGENT_HREF.exec(href)?.[1];
}
