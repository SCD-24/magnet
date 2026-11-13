import type { ToolCatalogAction } from '@magnet/api-contract/tool-catalog';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Switch } from '../routines/Switch';
import type { ToolItem } from './toolsApi';

/** Plain-language label of each risk class. */
export const RISK_LABELS: Record<ToolCatalogAction['risk'], string> = {
  read: 'Only reads',
  'write-reversible': 'Changes things that can be undone',
  'write-irreversible': 'Changes that cannot be undone',
  spend: 'Costs money',
};

/** Props of ToolCard. */
export interface ToolCardProps {
  tool: ToolItem;
  onToggle: (next: boolean) => Promise<void>;
  onReset: () => Promise<void>;
}

/** Status line of a card: a polite message, or an alert after a failure. */
interface Notice {
  text: string;
  failed: boolean;
}

/** Busy flag and status line of a card, with a runner that reports an action's outcome. */
function useRunner() {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const run = async (action: () => Promise<void>, ok: string, fail: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await action();
      setNotice({ text: ok, failed: false });
    } catch {
      setNotice({ text: fail, failed: true });
    }
    setBusy(false);
  };
  return { busy, notice, run };
}

/** The card's switch button, if rendered. */
function switchOf(root: RefObject<HTMLElement | null>): HTMLElement | null | undefined {
  return root.current?.querySelector<HTMLElement>('[role="switch"]');
}

/**
 * Toggle and reset handlers of one card. The switch is disabled while a save runs, which drops
 * its focus; once the save ends, focus goes back to it after a reset, or after a toggle made
 * while it had focus.
 */
function useCard({ tool, onToggle, onReset }: ToolCardProps) {
  const root = useRef<HTMLElement>(null);
  const refocus = useRef(false);
  const { busy, notice, run } = useRunner();
  useEffect(() => {
    if (busy || !refocus.current) return;
    refocus.current = false;
    switchOf(root)?.focus();
  }, [busy]);
  const toggle = (next: boolean): Promise<void> => {
    refocus.current = document.activeElement === switchOf(root);
    const ok = `${tool.displayName} ${next ? 'will' : 'will not'} be included in new agents.`;
    return run(() => onToggle(next), ok, 'Could not save. Try again.');
  };
  const reset = (): Promise<void> => {
    refocus.current = true;
    return run(onReset, `${tool.displayName} reset to default.`, 'Could not reset. Try again.');
  };
  return { root, busy, notice, toggle, reset };
}

function Actions({ actions }: { actions: ToolItem['actions'] }) {
  return (
    <details className="tool-actions">
      <summary>{`Actions (${String(actions.length)})`}</summary>
      <ul>
        {actions.map((action) => (
          <li key={action.name}>
            <span className="tool-action-name">{action.name}</span>
            <span className="tool-risk">{RISK_LABELS[action.risk]}</span>
            <span className="system-description">{action.description}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Props of SwitchRow. */
interface SwitchRowProps {
  tool: ToolItem;
  /** True while a save runs; the switch is disabled so a click is not silently dropped. */
  busy: boolean;
  onToggle: (next: boolean) => void;
}

function SwitchRow({ tool, busy, onToggle }: SwitchRowProps) {
  return (
    <div className="tool-switch-row">
      <span aria-hidden="true">Include in new agents</span>
      <Switch
        checked={tool.includeInNewAgents}
        label={`Include in new agents: ${tool.displayName}`}
        disabled={busy}
        onChange={onToggle}
      />
    </div>
  );
}

/** Props of DefaultNote. */
interface DefaultNoteProps {
  tool: ToolItem;
  /** True while a save runs; reset is disabled so a click is not silently dropped. */
  busy: boolean;
  onReset: () => void;
}

function DefaultNote({ tool, busy, onReset }: DefaultNoteProps) {
  if (tool.includeInNewAgents === tool.default) return null;
  return (
    <div className="app-actions">
      <span className="system-description">{`Default: ${tool.default ? 'On' : 'Off'}`}</span>
      <button type="button" className="button button-sm" disabled={busy} onClick={onReset}>
        Reset to default
      </button>
    </div>
  );
}

/**
 * Card of one tool: name, description, the "Include in new agents" switch, reset and actions.
 * @param props - the tool and the toggle and reset actions.
 * @returns the card.
 */
export function ToolCard(props: ToolCardProps) {
  const { tool } = props;
  const card = useCard(props);
  const headingId = `tool-${tool.id}`;
  return (
    <section ref={card.root} className="system-card" aria-labelledby={headingId}>
      <h2 id={headingId} className="system-card-title">
        {tool.displayName}
      </h2>
      <p className="system-description">{tool.description}</p>
      <SwitchRow tool={tool} busy={card.busy} onToggle={(next) => void card.toggle(next)} />
      <DefaultNote tool={tool} busy={card.busy} onReset={() => void card.reset()} />
      <Actions actions={tool.actions} />
      <p className="system-status" role={card.notice?.failed ? 'alert' : 'status'}>
        {card.notice?.text}
      </p>
    </section>
  );
}
