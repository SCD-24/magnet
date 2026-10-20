import { useState } from 'react';
import type { Agent } from '../api';
import type { SessionControl } from '../useSession';
import { useNewAgentShortcut } from './useNewAgentShortcut';

/** State of the New agent modal and of the request to open the created agent. */
export interface NewAgentControl {
  open: boolean;
  show: () => void;
  hide: () => void;
  created: (agent: Agent) => void;
  /** Opens an agent that exists already (restored, shown or active) and closes the modal. */
  openExisting: (id: string) => void;
  /** Agent to open with the composer focused; a new nonce per created agent. */
  openAgent?: { id: string; nonce: number };
}

/**
 * New agent modal state plus the Cmd/Ctrl+N shortcut. A created agent joins the session and is
 * opened with the composer focused, and the modal closes, in one update.
 * @param session - the session control (agent adder, phase and provider readiness).
 * @param blocked - whether another modal is open.
 * @returns the control passed down to the body.
 */
export function useNewAgent(
  session: Pick<SessionControl, 'addAgent' | 'phase' | 'modelProvidersReady'>,
  blocked: boolean,
): NewAgentControl {
  const [open, setOpen] = useState(false);
  const [openAgent, setOpenAgent] = useState<NewAgentControl['openAgent']>();
  const show = (): void => setOpen(true);
  const enabled = session.phase === 'ready' && session.modelProvidersReady !== false;
  useNewAgentShortcut({ enabled, blocked: blocked || open, onOpen: show });
  const openExisting = (id: string): void => {
    setOpenAgent((current) => ({ id, nonce: (current?.nonce ?? 0) + 1 }));
    setOpen(false);
  };
  const created = (agent: Agent): void => {
    session.addAgent(agent);
    openExisting(agent.id);
  };
  return { open, show, hide: () => setOpen(false), created, openExisting, openAgent };
}
