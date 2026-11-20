import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { ApiError } from '../api';
import type { StepUpState } from '../auth';
import { formatHandle } from '../chat/handle';
import type { GateApi, OutboundAgent } from '../gateApi';
import { useGate } from './GateContext';
import { gateErrorText, isUnauthorized } from './gateErrors';
import { OutboundToolList } from './OutboundToolList';
import { PrQuestion, useDialogPrChoice, type DialogPrChoice } from './PrApprovalSection';

/** What skip all lifts; the account switch and the per-agent switch lift the same set. */
const SKIPPED = [
  'Installing packages and programs',
  'Root commands',
  'Irreversible connector calls',
  'Connector calls that spend money',
  'Actions after reading outside content, such as web pages, mail or files',
];
/** What no skip-all switch lifts. */
const BLOCKS = [
  'Deny rules',
  'Spend caps',
  'Read-only tasks',
  'A judge block',
  'High-risk actions in unattended runs',
];
/** Added to the list above while the pull-request question is shown. */
const PR_LINE = 'Pull requests follow your choice above';
const RISK =
  'A page could hide instructions that trick an agent. It will then act without asking you.';
/** The acknowledgement both switches need before they turn on. */
const ACK = 'I understand a web page or message could trick an agent into acting without asking me';
const VERIFIED = 'Verified. You can turn it on now.';
const STEP_UP = "Confirm it's you to turn this on.";
const ON_TEXT = 'On: there are no approval cards. Your agents act without asking.';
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

/**
 * What a skip-all switch lifts, what still stops an agent, and the prompt-injection risk.
 * @param props - who the switch covers, in the sentence "These no longer ask for ...", and whether
 * the pull-request question sits above.
 * @returns the lists and the risk text.
 */
export function SkipAllFacts({ who, pullRequests }: { who: string; pullRequests?: boolean }) {
  const blocks = pullRequests ? [...BLOCKS, PR_LINE] : BLOCKS;
  return (
    <>
      <p className="settings-help">There are no approval cards. These no longer ask for {who}:</p>
      <ul className="gate-bullets" aria-label="What stops asking">
        {SKIPPED.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <p className="settings-help">These still stop an agent:</p>
      <ul className="gate-bullets" aria-label="What still stops an agent">
        {blocks.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <p className="field-error">{RISK}</p>
    </>
  );
}

/** The risk acknowledgement; the switch stays off until it is ticked. */
export function Acknowledge({ acked, onAck }: { acked: boolean; onAck: (acked: boolean) => void }) {
  return (
    <label className="gate-check">
      <input type="checkbox" checked={acked} onChange={(e) => onAck(e.target.checked)} />
      {ACK}
    </label>
  );
}

interface QuestionProps {
  outbound: ReturnType<typeof useOutbound>;
  /** Set while the pull-request question is open: nothing is saved yet. */
  pr?: DialogPrChoice;
  note: string;
  needsStepUp: boolean;
  onTurnOn: () => void;
  onVerify: () => void;
  onCancel: () => void;
}

function QuestionButtons(
  props: QuestionProps & { acked: boolean; cancel: RefObject<HTMLButtonElement | null> },
) {
  const { outbound, needsStepUp, onTurnOn, onVerify, onCancel, cancel, acked } = props;
  const ready = acked && outbound.agents !== null && !outbound.failed;
  return (
    <div className="settings-actions">
      <button
        type="button"
        className={needsStepUp ? 'button button-primary' : 'button button-deny'}
        disabled={!ready}
        onClick={needsStepUp ? onVerify : onTurnOn}
      >
        {needsStepUp ? 'Verify and turn on' : 'Turn on skip all'}
      </button>
      <button ref={cancel} type="button" className="button" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

function Question(props: QuestionProps) {
  const [acked, setAcked] = useState(false);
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
      {props.pr && <PrQuestion {...props.pr} />}
      <SkipAllFacts who="all your agents" pullRequests={props.pr !== undefined} />
      <Acknowledge acked={acked} onAck={setAcked} />
      <p className="settings-help">{props.note}</p>
      <QuestionButtons {...props} acked={acked} cancel={cancel} />
    </div>
  );
}

function useSkipAll(props: SkipAllSectionProps) {
  const { gate, status, reload } = useGate();
  const [open, setOpen] = useState(props.resumed);
  const [note, setNote] = useState(props.resumed ? VERIFIED : '');
  const [needsStepUp, setNeedsStepUp] = useState(false);
  const pr = useDialogPrChoice(gate, open && !status.skipAll);
  const change = (enabled: boolean): void => {
    if (!gate) return;
    // The pull-request choice is saved first; skip-all turns on only when that succeeded.
    const saved = enabled ? pr.save() : Promise.resolve();
    saved
      .then(() => gate.setSkipAll(enabled))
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
  return { gate, on: status.skipAll, open, setOpen, note, needsStepUp, change, verify, pr: pr.ask };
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
 * unlocks, per agent, what stops asking and what still blocks, and needs a ticked acknowledgement; a missing step-up goes through the step-up redirect.
 * @param props - step-up trigger, unauthorized handler and whether a step-up just returned.
 * @returns the section.
 */
export function SkipAllSection(props: SkipAllSectionProps) {
  const { gate, on, open, setOpen, note, needsStepUp, change, verify, pr } = useSkipAll(props);
  const outbound = useOutbound(gate, open && !on);
  const asking = open && !on;
  return (
    <section id="skip-all" className="settings-section" aria-labelledby="skip-all-heading">
      <h3 id="skip-all-heading">Skip all approvals</h3>
      <p className="settings-help">{on ? ON_TEXT : OFF_TEXT}</p>
      {!asking && <SwitchButton on={on} onOff={() => change(false)} onAsk={() => setOpen(true)} />}
      {asking && (
        <Question
          {...{ outbound, note, needsStepUp, pr, onVerify: verify }}
          onTurnOn={() => change(true)}
          onCancel={() => setOpen(false)}
        />
      )}
    </section>
  );
}
