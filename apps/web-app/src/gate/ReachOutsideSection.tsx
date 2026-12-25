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

export interface ReachOutsideSectionProps {
  agentId: string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  resumed?: boolean;
}

function useAgentTools(agentId: string, onUnauthorized: () => void): OutboundTool[] {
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
      .catch((error: unknown) => {
        if (current && isUnauthorized(error)) onUnauthorized();
      });
    return () => {
      current = false;
    };
  }, [active, gate, agentId, onUnauthorized]);
  return active ? tools : [];
}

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

export function ReachOutsideSection(props: ReachOutsideSectionProps) {
  const { agentId } = props;
  const { status } = useGate();
  const tools = useAgentTools(agentId, props.onUnauthorized);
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
