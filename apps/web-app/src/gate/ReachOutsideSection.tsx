import { useEffect, useId, useState, type ChangeEvent } from 'react';
import type { OutboundTool } from '../gateApi';
import { useGate } from './GateContext';
import { gateErrorText, isUnauthorized } from './gateErrors';
import { OutboundToolList } from './OutboundToolList';

const LABEL = 'May act on web content without asking';
const HELP = 'Other approvals still apply, such as writes based on web content and spend limits.';

/** Props of ReachOutsideSection. */
export interface ReachOutsideSectionProps {
  agentId: string;
  onUnauthorized: () => void;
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

/** Writes the override and reads the switches again; keeps the sentence for a failure. */
function useOverrideChange(agentId: string, onUnauthorized: () => void) {
  const { gate, reload } = useGate();
  const [message, setMessage] = useState('');
  const change = (enabled: boolean): void => {
    setMessage('');
    gate
      ?.setOverride(agentId, enabled)
      .then(() => reload())
      .catch((error: unknown) => {
        if (isUnauthorized(error)) onUnauthorized();
        else setMessage(gateErrorText(error));
      });
  };
  return { message, change };
}

/**
 * The agent's outside reach and its override, in the agent panel. Hidden for an agent with no
 * outbound tools. The override lifts only the destination gate, which the help line says.
 * @param props - the agent and the unauthorized handler.
 * @returns the section, or nothing.
 */
export function ReachOutsideSection({ agentId, onUnauthorized }: ReachOutsideSectionProps) {
  const { status } = useGate();
  const tools = useAgentTools(agentId);
  const { message, change } = useOverrideChange(agentId, onUnauthorized);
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
      <p role="status" aria-live="polite" className="settings-status">
        {message}
      </p>
    </section>
  );
}
