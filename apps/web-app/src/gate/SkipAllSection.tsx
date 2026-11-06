import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { ApiError } from '../api';
import type { StepUpState } from '../auth';
import { formatHandle } from '../chat/handle';
import type { GateApi, OutboundAgent } from '../gateApi';
import { useGate } from './GateContext';
import { gateErrorText, isUnauthorized } from './gateErrors';
import { OutboundToolList } from './OutboundToolList';

/** The ask after the agent read outside content; the per-agent switch lifts it too. */
export const TAINT_ASK =
  'Writes based on web content to sites that are not allowed or approved for the run';
/** What still asks while the user's skip-all is on. */
export const STILL_ASKS = [
  'Installing software on a computer (install_packages)',
  'Always-ask rules',
  'Spend limits',
  'Grant-level Approve',
  TAINT_ASK,
];
const VERIFIED = 'Verified. You can turn it on now.';
const STEP_UP = "Confirm it's you to turn this on.";
const ON_TEXT = 'On: your agents act on outside sites without asking.';
const OFF_TEXT = 'Off: your agents ask first.';
const QUESTION_ID = 'skip-all-question';

/** Props of SkipAllSection. */
export interface SkipAllSectionProps {
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Back from the step-up: the question opens again, and still needs a press. */
  resumed: boolean;
}

/** The list the question states as complete; `failed` keeps the switch out of reach. */
function useOutbound(gate: GateApi | undefined, open: boolean) {
  const [agents, setAgents] = useState<OutboundAgent[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open || !gate) return;
    setAgents(null);
    setFailed(false);
    gate
      .outbound()
      .then((out) => setAgents(out.agents))
      .catch(() => setFailed(true));
  }, [gate, open]);
  return { agents, failed };
}

function Unlocked({ agents, failed }: ReturnType<typeof useOutbound>) {
  if (failed) return <p className="field-error">Could not read your tools, so this stays off.</p>;
  if (agents === null) return <p className="settings-help">Reading your tools…</p>;
  if (agents.length === 0) return <p className="settings-help">No agent can reach outside now.</p>;
  return (
    <>
      <p className="settings-help">These can then act without asking:</p>
      {agents.map((agent) => {
        const handle = formatHandle(agent.handle);
        return (
          <div key={agent.agentId}>
            <h4 className="gate-agent">{handle}</h4>
            <OutboundToolList tools={agent.tools} label={`Outbound tools of ${handle}`} />
          </div>
        );
      })}
    </>
  );
}

/** The list of what still asks; the user's list unless `items` is given. */
export function StillAsks({ items = STILL_ASKS }: { items?: string[] }) {
  return (
    <>
      <p className="settings-help">These still ask:</p>
      <ul className="gate-bullets" aria-label="What still asks">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </>
  );
}

interface QuestionProps {
  outbound: ReturnType<typeof useOutbound>;
  note: string;
  needsStepUp: boolean;
  onTurnOn: () => void;
  onVerify: () => void;
  onCancel: () => void;
}

function QuestionButtons(props: QuestionProps & { cancel: RefObject<HTMLButtonElement> }) {
  const { outbound, needsStepUp, onTurnOn, onVerify, onCancel, cancel } = props;
  const ready = outbound.agents !== null && !outbound.failed;
  return (
    <div className="settings-actions">
      {needsStepUp ? (
        <button type="button" className="button button-primary" onClick={onVerify}>
          Verify and turn on
        </button>
      ) : (
        <button type="button" className="button button-deny" disabled={!ready} onClick={onTurnOn}>
          Turn on skip all
        </button>
      )}
      <button ref={cancel} type="button" className="button" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

function Question(props: QuestionProps) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    // Handled here: the settings dialog must not also close on this Escape.
    event.preventDefault();
    event.stopPropagation();
    props.onCancel();
  };
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape from the buttons inside bubbles to the group
    <div role="group" aria-labelledby={QUESTION_ID} className="gate-question" onKeyDown={onKeyDown}>
      <p id={QUESTION_ID} className="gate-agent">
        Turn on skip all approvals?
      </p>
      <Unlocked {...props.outbound} />
      <StillAsks />
      <p className="settings-help">{props.note}</p>
      <QuestionButtons {...props} cancel={cancel} />
    </div>
  );
}

function useSkipAll(props: SkipAllSectionProps) {
  const { gate, status, reload } = useGate();
  const [open, setOpen] = useState(props.resumed);
  const [note, setNote] = useState(props.resumed ? VERIFIED : '');
  const [needsStepUp, setNeedsStepUp] = useState(false);
  const change = (enabled: boolean): void => {
    if (!gate) return;
    gate
      .setSkipAll(enabled)
      .then(() => reload())
      .then(() => setOpen(false))
      .catch((error: unknown) => {
        if (isUnauthorized(error)) return props.onUnauthorized();
        const stepUp = error instanceof ApiError && error.code === 'step_up_required';
        setNeedsStepUp(stepUp);
        setNote(stepUp ? STEP_UP : gateErrorText(error));
      });
  };
  const verify = (): void => {
    void props.stepUp({ approvalId: '', threadId: '', returnTo: 'settings', skipAll: true });
  };
  return { gate, on: status.skipAll, open, setOpen, note, needsStepUp, change, verify };
}

function SwitchButton({ on, onOff, onAsk }: { on: boolean; onOff: () => void; onAsk: () => void }) {
  return (
    <button type="button" className="button" onClick={on ? onOff : onAsk}>
      {on ? 'Turn off' : 'Turn on…'}
    </button>
  );
}

/**
 * The user's skip-all switch. Turning it on first shows every outbound tool and connector it
 * unlocks, per agent, and what still asks; a missing step-up goes through the step-up redirect.
 * @param props - step-up trigger, unauthorized handler and whether a step-up just returned.
 * @returns the section.
 */
export function SkipAllSection(props: SkipAllSectionProps) {
  const { gate, on, open, setOpen, note, needsStepUp, change, verify } = useSkipAll(props);
  const outbound = useOutbound(gate, open && !on);
  const asking = open && !on;
  return (
    <section id="skip-all" className="settings-section" aria-labelledby="skip-all-heading">
      <h3 id="skip-all-heading">Skip all approvals</h3>
      <p className="settings-help">{on ? ON_TEXT : OFF_TEXT}</p>
      {!asking && <SwitchButton on={on} onOff={() => change(false)} onAsk={() => setOpen(true)} />}
      {asking && (
        <Question
          {...{ outbound, note, needsStepUp, onVerify: verify }}
          onTurnOn={() => change(true)}
          onCancel={() => setOpen(false)}
        />
      )}
    </section>
  );
}
