import { useEffect, useId, useState, type ChangeEvent } from 'react';
import type { StepUpState } from '../auth';
import type { OutboundTool } from '../gateApi';
import { useGate } from './GateContext';
import {
  gateErrorText,
  isUnauthorized,
  needsStepUp,
  STEP_UP_TEXT,
  VERIFIED_TEXT,
} from './gateErrors';
import { OutboundToolList } from './OutboundToolList';
import { WriteStatus } from './WriteStatus';

const LABEL = 'May act on web content without asking';
const HELP = 'Other approvals still apply, such as writes based on web content and spend limits.';

/** Props of ReachOutsideSection. */
export interface ReachOutsideSectionProps {
  agentId: string;
  /** Turning the override on may need a step-up; turning it off never does. */
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Back from the step-up this switch asked for: it says so, and the user ticks it again. */
  resumed?: boolean;
}

/** The agent's outbound tools while the gate enforces; none when they cannot be read. */
function useAgentTools(agentId: string): OutboundTool[] {
  const { status, gate } = useGate();
  const [tools, setTools] = useState<OutboundTool[]>([]);
  const active = status.mode === 'enforce';
  useEffect(() => {
    setTools([]);
    if (!active || !gate) return undefined;
    let current = true;
    gate
      .outbound()
      .then(({ agents }) => {
        if (current) setTools(agents.find((a) => a.agentId === agentId)?.tools ?? []);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [active, gate, agentId]);
  return active ? tools : [];
}

/**
 * Writes the override and reads the switches again; keeps the sentence for a failure, and offers
 * the step-up redirect when turning it on needs one.
 */
function useOverrideChange(props: ReachOutsideSectionProps) {
  const { agentId, onUnauthorized } = props;
  const { gate, reload } = useGate();
  const [message, setMessage] = useState(props.resumed ? VERIFIED_TEXT : '');
  const [verifying, setVerifying] = useState(false);
  const change = (enabled: boolean): void => {
    setMessage('');
    setVerifying(false);
    gate
      ?.setOverride(agentId, enabled)
      .then(() => reload())
      .catch((error: unknown) => {
        if (isUnauthorized(error)) return onUnauthorized();
        setVerifying(needsStepUp(error));
        setMessage(needsStepUp(error) ? STEP_UP_TEXT : gateErrorText(error));
      });
  };
  const verify = (): void => {
    void props.stepUp({ approvalId: '', agentId, overrideAgentId: agentId });
  };
  return { message, change, verify: verifying ? verify : undefined };
}

/**
 * The agent's outside reach and its override, in the agent panel. Hidden for an agent with no
 * outbound tools. The override lifts only the destination gate, which the help line says.
 * @param props - the agent, step-up trigger, unauthorized handler and whether a step-up returned.
 * @returns the section, or nothing.
 */
export function ReachOutsideSection(props: ReachOutsideSectionProps) {
  const { agentId } = props;
  const { status } = useGate();
  const tools = useAgentTools(agentId);
  const { message, change, verify } = useOverrideChange(props);
  const id = useId();
  if (tools.length === 0) return null;
  const checked = status.overrideAgentIds.includes(agentId);
  const onChange = (event: ChangeEvent<HTMLInputElement>): void => change(event.target.checked);
  return (
    <section className="settings-section" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`}>Can reach outside</h3>
      <OutboundToolList tools={tools} label="Outbound tools" />
      <label className="gate-check">
        <input type="checkbox" aria-describedby={`${id}-help`} {...{ checked, onChange }} />
        {LABEL}
      </label>
      <p id={`${id}-help`} className="settings-help">
        {HELP}
      </p>
      <WriteStatus {...{ message, verify }} verifyLabel="Verify to let it act on web content" />
    </section>
  );
}
