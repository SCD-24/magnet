import type { ToolCatalogAction } from '@magnet/api-contract/tool-catalog';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { tooManyActionsCopy } from '../api';
import { SettingRow } from '../settings/SettingRow';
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
    } catch (error) {
      setNotice({ text: tooManyActionsCopy(error, 'defaults') ?? fail, failed: true });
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

/** The disclosed list of what a tool can do, with its risk labels. */
function ActionList({ actions }: { actions: ToolItem['actions'] }) {
  return (
    <ul>
      {actions.map((action) => (
        <li key={action.name}>
          <span className="tool-action-name">{action.name}</span>
          <span className="tool-risk">{RISK_LABELS[action.risk]}</span>
          <span className="system-description">{action.description}</span>
        </li>
      ))}
    </ul>
  );
}

/** Props of MoreDetails. */
interface MoreDetailsProps {
  tool: ToolItem;
  /** True while a save runs; reset is disabled so a click is not silently dropped. */
  busy: boolean;
  onReset: () => void;
}

/** Disclosure with the per-tool actions: reset to default (when changed) and the action list. */
function MoreDetails({ tool, busy, onReset }: MoreDetailsProps) {
  const changed = tool.includeInNewAgents !== tool.default;
  return (
    <details className="tool-actions">
      <summary>More</summary>
      {changed && (
        <div className="app-actions">
          <span className="system-description">{`Default: ${tool.default ? 'On' : 'Off'}`}</span>
          <button type="button" className="button button-sm" disabled={busy} onClick={onReset}>
            Reset to default
          </button>
        </div>
      )}
      <ActionList actions={tool.actions} />
    </details>
  );
}

/**
 * One tool as a setting row: name, description, the "New agents get this" switch, and a
 * disclosure with reset and the tool's actions.
 * @param props - the tool and the toggle and reset actions.
 * @returns the row.
 */
export function ToolCard(props: ToolCardProps) {
  const { tool } = props;
  const card = useCard(props);
  const headingId = `tool-${tool.id}`;
  return (
    <section ref={card.root} className="tool-row" aria-labelledby={headingId}>
      <SettingRow heading labelId={headingId} label={tool.displayName} help={tool.description}>
        <Switch
          checked={tool.includeInNewAgents}
          label={`${tool.displayName}: New agents get this`}
          disabled={card.busy}
          onChange={(next) => void card.toggle(next)}
        />
      </SettingRow>
      <MoreDetails tool={tool} busy={card.busy} onReset={() => void card.reset()} />
      <p className="system-status" role={card.notice?.failed ? 'alert' : 'status'}>
        {card.notice?.text}
      </p>
    </section>
  );
}
