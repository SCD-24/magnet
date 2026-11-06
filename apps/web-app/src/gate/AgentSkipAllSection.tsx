import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { ApiError } from '../api';
import type { StepUpState } from '../auth';
import type { GateApi, OutboundTool } from '../gateApi';
import { useGate } from './GateContext';
import { gateErrorText, isUnauthorized } from './gateErrors';
import { OutboundToolList } from './OutboundToolList';
import { STILL_ASKS, StillAsks, TAINT_ASK } from './SkipAllSection';

const LABEL = 'Skip all approvals for this agent';
const QUESTION = 'Skip all approvals for this agent?';
const ACK =
  'I understand a web page or message could trick this agent into acting without asking me';
const LIFTS = [
  'The check on which sites it may reach',
  'Questions from the judge',
  'Questions from plain rules',
  'The check after it reads outside content, such as web pages, mail or files',
];
const RISK =
  'A page could hide instructions that trick the agent. This agent will then act without asking you.';
/** The user's list without the outside-content ask, plus what no switch lifts. */
const AGENT_STILL_ASKS = [
  ...STILL_ASKS.filter((item) => item !== TAINT_ASK),
  'Installing desktop programs',
  'Deny rules',
  'Proactive mode',
];
const VERIFIED = 'Verified. You can turn it on now.';
const STEP_UP = "Confirm it's you to turn this on.";

/** Props of AgentSkipAllSection. */
export interface AgentSkipAllSectionProps {
  agentId: string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Back from the step-up: the question opens again, and still needs both presses. */
  resumed: boolean;
}

/** The agent's outbound tools while the question is open; `failed` keeps the switch off. */
function useAgentOutbound(gate: GateApi | undefined, agentId: string, open: boolean) {
  const [tools, setTools] = useState<OutboundTool[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open || !gate) return;
    setTools(null);
    setFailed(false);
    gate
      .outbound()
      .then(({ agents }) => setTools(agents.find((a) => a.agentId === agentId)?.tools ?? []))
      .catch(() => setFailed(true));
  }, [gate, agentId, open]);
  return { tools, failed };
}

type Outbound = ReturnType<typeof useAgentOutbound>;

function Tools({ tools, failed }: Outbound) {
  if (failed) return <p className="field-error">Could not read its tools, so this stays off.</p>;
  if (tools === null) return <p className="settings-help">Reading its tools…</p>;
  if (tools.length === 0) return <p className="settings-help">It has no outbound tools now.</p>;
  return (
    <>
      <p className="settings-help">It can then use these without asking:</p>
      <OutboundToolList tools={tools} label="Outbound tools of this agent" />
    </>
  );
}

function Lifts() {
  return (
    <>
      <p className="settings-help">This stops these asks for this agent:</p>
      <ul className="gate-bullets" aria-label="What stops asking">
        {LIFTS.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
      <p className="field-error">{RISK}</p>
    </>
  );
}

interface QuestionProps {
  outbound: Outbound;
  note: string;
  needsStepUp: boolean;
  onTurnOn: () => void;
  onVerify: () => void;
  onCancel: () => void;
}

function Buttons(props: QuestionProps & { acked: boolean; cancel: RefObject<HTMLButtonElement> }) {
  const { outbound, needsStepUp, acked, cancel } = props;
  const ready = acked && outbound.tools !== null && !outbound.failed;
  return (
    <div className="settings-actions">
      <button
        type="button"
        className={needsStepUp ? 'button button-primary' : 'button button-deny'}
        disabled={!ready}
        onClick={needsStepUp ? props.onVerify : props.onTurnOn}
      >
        {needsStepUp ? 'Verify and turn on' : 'Turn on skip all for this agent'}
      </button>
      <button ref={cancel} type="button" className="button" onClick={props.onCancel}>
        Cancel
      </button>
    </div>
  );
}

function Acknowledge({ acked, onAck }: { acked: boolean; onAck: (acked: boolean) => void }) {
  const onChange = (event: ChangeEvent<HTMLInputElement>): void => onAck(event.target.checked);
  return (
    <label className="gate-check">
      <input type="checkbox" checked={acked} onChange={onChange} />
      {ACK}
    </label>
  );
}

/** The step-up, verified or error sentence, announced as it appears. */
function Note({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="settings-help">
      {text}
    </p>
  );
}

function Question(props: QuestionProps) {
  const id = useId();
  const [acked, setAcked] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    // Handled here: the agent panel must not also close on this Escape.
    event.preventDefault();
    event.stopPropagation();
    props.onCancel();
  };
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape from the controls inside bubbles to the group
    <div role="group" aria-labelledby={id} className="gate-question" onKeyDown={onKeyDown}>
      <h4 id={id} className="gate-agent">
        {QUESTION}
      </h4>
      <Lifts />
      <Tools {...props.outbound} />
      <StillAsks items={AGENT_STILL_ASKS} />
      <Acknowledge acked={acked} onAck={setAcked} />
      <Note text={props.note} />
      <Buttons {...props} acked={acked} cancel={cancel} />
    </div>
  );
}

/** Writes the switch and reads the switches again; a missing step-up offers the redirect. */
function useAgentSkipAll(props: AgentSkipAllSectionProps) {
  const { gate, status, reload } = useGate();
  const [open, setOpen] = useState(props.resumed);
  const [note, setNote] = useState(props.resumed ? VERIFIED : '');
  const [needsStepUp, setNeedsStepUp] = useState(false);
  const change = (enabled: boolean): void => {
    setNote('');
    gate
      ?.setAgentSkipAll(props.agentId, enabled)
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
    void props.stepUp({ approvalId: '', agentId: props.agentId, skipAllAgentId: props.agentId });
  };
  return { gate, status, open, setOpen, note, needsStepUp, change, verify };
}

interface SwitchProps {
  on: boolean;
  asking: boolean;
  onAsk: () => void;
  onOff: () => void;
}

/** Ticking only opens the question; unticking turns it off at once. */
function Switch({ on, asking, onAsk, onOff }: SwitchProps) {
  const onChange = (event: ChangeEvent<HTMLInputElement>): void =>
    event.target.checked ? onAsk() : onOff();
  return (
    <label className="gate-check">
      <input type="checkbox" checked={on} disabled={asking} onChange={onChange} />
      {LABEL}
    </label>
  );
}

/**
 * The agent's own skip-all switch, in the agent panel while the gate enforces. Unlike the user's
 * switch it also lifts the ask after outside content, so turning it on needs a ticked
 * acknowledgement and a press; turning it off needs neither.
 * @param props - the agent, step-up trigger, unauthorized handler and whether a step-up returned.
 * @returns the section, or nothing outside enforce mode.
 */
export function AgentSkipAllSection(props: AgentSkipAllSectionProps) {
  const { gate, status, open, setOpen, note, needsStepUp, change, verify } = useAgentSkipAll(props);
  const on = status.skipAllAgentIds.includes(props.agentId);
  const asking = open && !on;
  const outbound = useAgentOutbound(gate, props.agentId, asking);
  const id = useId();
  if (status.mode !== 'enforce') return null;
  return (
    <section className="settings-section" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`}>Skip all approvals</h3>
      <Switch on={on} asking={asking} onAsk={() => setOpen(true)} onOff={() => change(false)} />
      {asking && (
        <Question
          {...{ outbound, note, needsStepUp, onVerify: verify }}
          onTurnOn={() => change(true)}
          onCancel={() => setOpen(false)}
        />
      )}
      {!asking && <Note text={note} />}
    </section>
  );
}
