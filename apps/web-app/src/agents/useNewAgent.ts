import { useState } from 'react';
import type { AgentPanelSection } from '../chat/useAgentPanel';
import type { Agent } from '../api';
import type { ReopenTarget } from '../chat/useChat';
import type { SessionControl } from '../useSession';
import { useNewAgentShortcut } from './useNewAgentShortcut';

/** State of the New agent modal and of the request to open the created agent. */
export interface NewAgentControl {
  open: boolean;
  show: () => void;
  /**
   * Opens the modal for a caller that wants the created agent itself ("New agent" inside a room).
   * `onCreated` runs instead of opening the new agent's chat, so the user stays where they are.
   */
  showThen: (onCreated: (agent: Agent) => void) => void;
  /** Opens the modal with an agent definition picked ("Create agent from this"). */
  showFrom: (template: string) => void;
  /** Key of the definition the modal opens with, if any. */
  template?: string;
  hide: () => void;
  created: (agent: Agent) => void;
  /** Opens an agent that exists already (restored, shown or active) and closes the modal. */
  openExisting: (id: string, link?: ReopenTarget, section?: AgentPanelSection) => void;
  /**
   * Agent to open with the composer focused (on `link`'s thread, if given); a new nonce per
   * request. With a `section`, the agent panel opens on it.
   */
  openAgent?: { id: string; nonce: number; link?: ReopenTarget; section?: AgentPanelSection };
}

type Handoff = { run: (agent: Agent) => void } | null;

/** Whether the modal is open, the definition it opens with, and who gets the created agent. */
function useModalState() {
  const [open, setOpen] = useState(false);
  const [template, setTemplate] = useState<string | undefined>(undefined);
  // Boxed, because a function in state would be called as an updater.
  const [handoff, setHandoff] = useState<Handoff>(null);
  const showWith = (key: string | undefined, then: Handoff = null): void => {
    setTemplate(key);
    setHandoff(then);
    setOpen(true);
  };
  const close = (): void => {
    setOpen(false);
    setHandoff(null);
  };
  return { open, template, handoff, showWith, close };
}

/**
 * New agent modal state plus the Cmd/Ctrl+N shortcut. A created agent joins the session and is
 * opened with the composer focused, and the modal closes, in one update. A modal opened with
 * `showThen` hands the created agent to its callback instead and opens nothing.
 * @param session - the session control (agent adder, phase and provider readiness).
 * @param blocked - whether another modal is open.
 * @returns the control passed down to the body.
 */
export function useNewAgent(
  session: Pick<SessionControl, 'addAgent' | 'phase' | 'modelProvidersReady'>,
  blocked: boolean,
): NewAgentControl {
  const { open, template, handoff, showWith, close } = useModalState();
  const [openAgent, setOpenAgent] = useState<NewAgentControl['openAgent']>();
  const show = (): void => showWith(undefined);
  const showThen = (run: (agent: Agent) => void): void => showWith(undefined, { run });
  const enabled = session.phase === 'ready' && session.modelProvidersReady !== false;
  useNewAgentShortcut({ enabled, blocked: blocked || open, onOpen: show });
  const openExisting = (id: string, link?: ReopenTarget, section?: AgentPanelSection): void => {
    setOpenAgent((current) => ({ id, link, section, nonce: (current?.nonce ?? 0) + 1 }));
    close();
  };
  const created = (agent: Agent): void => {
    session.addAgent(agent);
    if (!handoff) return openExisting(agent.id);
    close();
    handoff.run(agent);
  };
  return {
    ...{ open, show, showThen, showFrom: (key: string) => showWith(key), template, hide: close },
    ...{ created, openExisting, openAgent },
  };
}
