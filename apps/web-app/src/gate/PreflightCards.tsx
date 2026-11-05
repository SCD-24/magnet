import { useEffect, useId, useRef, useState } from 'react';
import type { ChatState } from '../chat/chatState';
import { formatHandle } from '../chat/handle';
import { LIFT_DISCLOSURE } from './disclosure';
import { useGate } from './GateContext';
import { gateErrorText } from './gateErrors';
import {
  alreadyAllowed,
  loadPreflight,
  preflightOptions,
  type PreflightEntry,
  type PreflightOption,
} from './preflightModel';

const OTHERS_ASK = 'Other sites will still ask, and so does any high-risk action.';

/** Props of PreflightCards. */
export interface PreflightCardsProps {
  state: Pick<ChatState, 'pending' | 'owners'>;
}

/** Learns of a run from its task in this thread, once it exists: nothing is held for the answer. */
function usePreflightEntries({ pending, owners }: PreflightCardsProps['state']) {
  const { status, gate, seenRuns } = useGate();
  const [entries, setEntries] = useState<PreflightEntry[]>([]);
  const asked = useRef(new Set<string>());
  const active = status.mode === 'enforce' && !status.skipAll;
  const overrides = status.overrideAgentIds;
  useEffect(() => {
    if (!active || !gate) return;
    for (const taskId of pending) {
      const agentId = owners[taskId];
      if (!agentId || overrides.includes(agentId) || asked.current.has(taskId)) continue;
      asked.current.add(taskId);
      loadPreflight(gate, taskId, agentId, seenRuns)
        .then((entry) => entry && setEntries((all) => [...all, entry]))
        .catch(() => undefined);
    }
  }, [active, gate, pending, owners, overrides, seenRuns]);
  return active ? entries : [];
}

interface OptionProps {
  option: PreflightOption;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

function OptionRow({ option, checked, onChange }: OptionProps) {
  return (
    <label className="gate-check">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {option.label}
      {option.detail && `: ${option.detail}`}
    </label>
  );
}

function AskingTools({ entry }: { entry: PreflightEntry }) {
  const tools = entry.tools.filter((tool) => tool.hosts.length === 0);
  if (tools.length === 0) return null;
  const names = tools.map((tool) => tool.name).join(', ');
  return <p className="approval-row">{`${names}: asks for each new site.`}</p>;
}

function AlreadyAllowed({ entry }: { entry: PreflightEntry }) {
  const names = alreadyAllowed(entry);
  if (names.length === 0) return null;
  return <p className="approval-row">{`Already allowed: ${names.join(', ')}`}</p>;
}

function useChoices(entry: PreflightEntry) {
  const options = preflightOptions(entry);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string, on: boolean): void =>
    setChosen((now) => {
      const next = new Set(now);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  const picked = options.filter((option) => chosen.has(option.key));
  return { options, chosen, toggle, picked };
}

interface CardProps {
  entry: PreflightEntry;
  onClose: () => void;
}

/** Writes the picked hosts as run grants and keeps the sentence that reports it. */
function useAccept(taskId: string, picked: PreflightOption[]) {
  const { gate } = useGate();
  const [message, setMessage] = useState('');
  const [done, setDone] = useState(false);
  const accept = (): void => {
    const hosts = [...new Set(picked.flatMap((option) => option.hosts))];
    gate
      ?.grantRun(taskId, hosts)
      .then(() => {
        setDone(true);
        setMessage(`Allowed for this run: ${picked.map((option) => option.label).join(', ')}.`);
      })
      .catch((error: unknown) => setMessage(gateErrorText(error)));
  };
  return { message, done, accept };
}

function Options({ choices }: { choices: ReturnType<typeof useChoices> }) {
  return (
    <fieldset className="gate-options">
      <legend>Allow for this run</legend>
      {choices.options.map((option) => (
        <OptionRow
          key={option.key}
          option={option}
          checked={choices.chosen.has(option.key)}
          onChange={(on) => choices.toggle(option.key, on)}
        />
      ))}
    </fieldset>
  );
}

interface ButtonsProps {
  offering: boolean;
  canAccept: boolean;
  done: boolean;
  onAccept: () => void;
  onClose: () => void;
}

function Buttons({ offering, canAccept, done, onAccept, onClose }: ButtonsProps) {
  const primary = 'button button-primary';
  return (
    <div className="approval-actions">
      {offering && (
        <button type="button" className={primary} disabled={!canAccept} onClick={onAccept}>
          Allow for this run
        </button>
      )}
      <button type="button" className="button" onClick={onClose}>
        {done ? 'Close' : 'Not now'}
      </button>
    </div>
  );
}

function Choices({ entry, onClose }: CardProps) {
  const choices = useChoices(entry);
  const { message, done, accept } = useAccept(entry.taskId, choices.picked);
  const offering = choices.options.length > 0 && !done;
  const canAccept = choices.picked.length > 0;
  return (
    <>
      {offering && <Options choices={choices} />}
      {offering && <p className="approval-row approval-risk">{LIFT_DISCLOSURE}</p>}
      <p role="status" aria-live="polite" className="approval-row approval-status">
        {message}
      </p>
      <Buttons {...{ offering, canAccept, done, onClose }} onAccept={accept} />
    </>
  );
}

function PreflightCard({ entry, onClose }: CardProps) {
  const titleId = useId();
  return (
    <li className="turn turn-approval">
      <article aria-labelledby={titleId} className="approval">
        <h3 id={titleId} className="approval-title">
          {`${formatHandle(entry.handle)} can reach outside`}
        </h3>
        <AskingTools entry={entry} />
        <AlreadyAllowed entry={entry} />
        <p className="approval-row approval-risk">{OTHERS_ASK}</p>
        <Choices entry={entry} onClose={onClose} />
      </article>
    </li>
  );
}

/**
 * The pre-flight: when a run of this thread starts while the user is here, one card per agent lists
 * its tools, the allowlist and the bundles, and writes run grants for what the user picks. It does
 * not predict sites and does not hold the run.
 * @param props - the thread's pending tasks and their owners.
 * @returns the cards, as list items of the thread.
 */
export function PreflightCards({ state }: PreflightCardsProps) {
  const entries = usePreflightEntries(state);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const open = entries.filter((e) => state.pending.includes(e.taskId) && !closed.has(e.taskId));
  return (
    <>
      {open.map((entry) => (
        <PreflightCard
          key={entry.taskId}
          entry={entry}
          onClose={() => setClosed((now) => new Set(now).add(entry.taskId))}
        />
      ))}
    </>
  );
}
