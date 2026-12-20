import { useState } from 'react';
import type { AgentPanelSection } from '../chat/useAgentPanel';
import type { Agent } from '../api';
import type { ReopenTarget } from '../chat/useChat';
import type { SessionControl } from '../useSession';
import { useNewAgentShortcut } from './useNewAgentShortcut';

export interface NewAgentControl {
  open: boolean;
  show: () => void;
  showThen: (onCreated: (agent: Agent) => void) => void;
  showFrom: (template: string) => void;
  template?: string;
  hide: () => void;
  created: (agent: Agent) => void;
  openExisting: (id: string, link?: ReopenTarget, section?: AgentPanelSection) => void;
  openAgent?: { id: string; nonce: number; link?: ReopenTarget; section?: AgentPanelSection };
}

type Handoff = { run: (agent: Agent) => void } | null;

function useModalState() {
  const [open, setOpen] = useState(false);
  const [template, setTemplate] = useState<string | undefined>(undefined);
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
