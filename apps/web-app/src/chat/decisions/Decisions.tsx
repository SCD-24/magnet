import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Agent, Api } from '../../api';
import { DecisionsChip } from './DecisionsChip';
import { DecisionsPanel } from './DecisionsPanel';
import type { DecisionsScope } from './decisionsText';
import { useDecisions } from './useDecisions';

export interface DecisionsProps {
  api: Api;
  threadId: string | undefined;
  agents: Agent[];
  scope: DecisionsScope;
  goal?: string | null | undefined;
}

export function useDecisionsView({ api, threadId, agents, scope }: Omit<DecisionsProps, 'goal'>) {
  const data = useDecisions(api, threadId);
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const retried = useRef(false);
  useEffect(() => setOpen(false), [threadId]);
  const count = data.decisions === null ? 0 : data.decisions.length;
  const shown = count > 0 || data.failed || open;
  const toggle = (): void => {
    if (!open) void data.reload();
    setOpen(!open);
  };
  const retry = (): void => {
    retried.current = true;
    void data.reload().then((ok) => {
      if (ok && retried.current) heading.current?.focus();
      retried.current = false;
    });
  };
  const close = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !open) return;
    event.stopPropagation();
    setOpen(false);
    chip.current?.focus();
  };
  const chipNode = shown ? (
    <DecisionsChip
      ref={chip}
      count={data.decisions === null ? null : count}
      open={open}
      onToggle={toggle}
    />
  ) : null;
  const panel = open ? (
    <DecisionsPanel ref={heading} state={data} agents={agents} scope={scope} onRetry={retry} />
  ) : null;
  return { chipNode, panel, close };
}
