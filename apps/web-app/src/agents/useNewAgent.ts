import { useState } from 'react';
import type { Agent } from '../api';
import type { ReopenTarget } from '../chat/useChat';
import type { SessionControl } from '../useSession';
import { useNewAgentShortcut } from './useNewAgentShortcut';

/** State of the New agent modal and of the request to open the created agent. */
export interface NewAgentControl {
  open: boolean;
  show: () => void;
  /** Opens the modal with an agent definition picked ("Create agent from this"). */
  showFrom: (template: string) => void;
  /** Key of the definition the modal opens with, if any. */
  template?: string;
  hide: () => void;
  created: (agent: Agent) => void;
  /** Opens an agent that exists already (restored, shown or active) and closes the modal. */
  openExisting: (id: string, link?: ReopenTarget) => void;
  /** Agent to open with the composer focused (on `link`'s thread, if given); a new nonce per request. */
  openAgent?: { id: string; nonce: number; link?: ReopenTarget };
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
  const [template, setTemplate] = useState<string | undefined>(undefined);
  const [openAgent, setOpenAgent] = useState<NewAgentControl['openAgent']>();
  const showWith = (key: string | undefined): void => {
    setTemplate(key);
    setOpen(true);
  };
  const show = (): void => showWith(undefined);
  const enabled = session.phase === 'ready' && session.modelProvidersReady !== false;
  useNewAgentShortcut({ enabled, blocked: blocked || open, onOpen: show });
  const openExisting = (id: string, link?: ReopenTarget): void => {
    setOpenAgent((current) => ({ id, link, nonce: (current?.nonce ?? 0) + 1 }));
    setOpen(false);
  };
  const created = (agent: Agent): void => {
    session.addAgent(agent);
    openExisting(agent.id);
  };
  const hide = (): void => setOpen(false);
  return { open, show, showFrom: showWith, template, hide, created, openExisting, openAgent };
}
