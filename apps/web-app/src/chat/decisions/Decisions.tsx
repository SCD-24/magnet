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
  working?: boolean | undefined;
}

export function useDecisionsView({
  api,
  threadId,
  agents,
  scope,
  working,
}: Omit<DecisionsProps, 'goal'>) {
  const data = useDecisions(api, threadId, working === true);
  const [open, setOpen] = useState(false);
  const [kept, setKept] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    setOpen(false);
    setKept(false);
    setRetrying(false);
  }, [threadId]);
  const count = data.decisions === null ? 0 : data.decisions.length;
  const shown = count > 0 || open || kept || (data.failed && data.decisions !== null);
  const toggle = (): void => {
    if (!open) void data.reload();
    setOpen(!open);
    setKept(true);
  };
  const retry = (): void => {
    setRetrying(true);
    heading.current?.focus();
    void data.reload().then(() => {
      setRetrying(false);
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
    <DecisionsPanel
      ref={heading}
      state={data}
      agents={agents}
      scope={scope}
      retrying={retrying}
      onRetry={retry}
    />
  ) : null;
  return { chipNode, panel, close };
}
