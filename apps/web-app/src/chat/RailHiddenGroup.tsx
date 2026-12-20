import { useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Agent } from '../api';
import { formatHandle } from './handle';

export const HIDDEN_LABEL = 'Hidden';

function focusNeighbour(root: HTMLElement | null, id: string): void {
  const rows = Array.from(root?.querySelectorAll<HTMLElement>('.rail-item[data-agent-id]') ?? []);
  const at = rows.findIndex((row) => row.dataset.agentId === id);
  const next = rows[at + 1] ?? rows[at - 1];
  const fallback = root?.closest('nav')?.querySelector<HTMLElement>('[aria-current="true"]');
  (next ?? fallback)?.focus();
}

interface HiddenActionsProps {
  agent: Agent;
  onShow: () => void;
  onArchive?: () => void;
}

function HiddenActions({ agent, onShow, onArchive }: HiddenActionsProps) {
  const handle = <span className="visually-hidden"> {formatHandle(agent.handle)}</span>;
  return (
    <div className="rail-hidden-actions">
      <button type="button" className="rail-hidden-action" onClick={onShow}>
        Show in sidebar{handle}
      </button>
      {onArchive && (
        <button type="button" className="rail-hidden-action" onClick={onArchive}>
          Archive{handle}
        </button>
      )}
    </div>
  );
}

export interface HiddenGroupProps {
  hiddenAgents?: Agent[];
  onUnhide?: (id: string) => void;
  onArchive?: (id: string) => void;
  restoreFocus: (id: string | null, main?: boolean) => void;
  selectedId?: string;
  renderRow: (agent: Agent) => ReactNode;
}

interface HiddenListProps extends HiddenGroupProps {
  id: string;
  open: boolean;
  agents: Agent[];
  root: RefObject<HTMLDivElement | null>;
}

function HiddenList({ id, open, agents, root, ...props }: HiddenListProps) {
  const { onUnhide, onArchive, restoreFocus, renderRow } = props;
  const archive = (agentId: string): void => {
    focusNeighbour(root.current, agentId);
    onArchive?.(agentId);
  };
  const show = (agentId: string): void => {
    restoreFocus(agentId, true);
    onUnhide?.(agentId);
  };
  return (
    <ul id={id} className="rail-hidden-list" aria-label="Hidden agents" hidden={!open}>
      {agents.map((agent) => (
        <li key={agent.id} className="rail-hidden-row">
          {renderRow(agent)}
          <HiddenActions
            agent={agent}
            onShow={() => show(agent.id)}
            onArchive={onArchive && (() => archive(agent.id))}
          />
        </li>
      ))}
    </ul>
  );
}

function Chevron() {
  return (
    <svg
      className="rail-hidden-chevron"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4 6l4 4 4-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface ToggleProps {
  count: number;
  open: boolean;
  listId: string;
  onToggle: () => void;
}

function HiddenToggle({ count, open, listId, onToggle }: ToggleProps) {
  return (
    <button
      type="button"
      className="rail-hidden-toggle"
      data-count={count}
      aria-expanded={open}
      aria-controls={listId}
      onClick={onToggle}
    >
      <Chevron />
      <span className="rail-hidden-text">
        {HIDDEN_LABEL} ({count})
      </span>
    </button>
  );
}

export function HiddenGroup(props: HiddenGroupProps) {
  const { hiddenAgents, selectedId } = props;
  const selectedHidden = !!hiddenAgents?.some((a) => a.id === selectedId);
  const [open, setOpen] = useState(selectedHidden);
  const [seenId, setSeenId] = useState(selectedId);
  if (selectedId !== seenId) {
    setSeenId(selectedId);
    if (selectedHidden) setOpen(true);
  }
  const root = useRef<HTMLDivElement>(null);
  const listId = useId();
  if (!hiddenAgents || hiddenAgents.length === 0) return null;
  return (
    <div ref={root} className="rail-hidden">
      <HiddenToggle
        count={hiddenAgents.length}
        open={open}
        listId={listId}
        onToggle={() => setOpen(!open)}
      />
      <HiddenList {...props} id={listId} open={open} agents={hiddenAgents} root={root} />
    </div>
  );
}
