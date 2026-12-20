import { useEffect, useId, useRef } from 'react';
import type { Agent } from '../api';
import { DEFAULT_AGENT_REASON } from '../chat/defaultAgentReason';
import { formatHandle } from '../chat/handle';

export const ARCHIVE_FIRST = 'Archive this agent first; only archived agents can be deleted.';

export interface DangerZoneSectionProps {
  agent: Agent;
  isDefault: boolean;
  error: string;
  onArchive: () => void;
  onUnarchive: () => void;
  onDelete: () => void;
}

interface ActionProps {
  label: string;
  disabled: boolean;
  describedBy?: string;
  danger?: boolean;
  onClick: () => void;
}

function Action({ label, disabled, describedBy, danger = false, onClick }: ActionProps) {
  return (
    <button
      type="button"
      className={danger ? 'button button-danger' : 'button'}
      aria-disabled={disabled || undefined}
      aria-describedby={disabled ? describedBy : undefined}
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      {label}
    </button>
  );
}

function reasonOf(archived: boolean, isDefault: boolean): string {
  if (isDefault) return DEFAULT_AGENT_REASON;
  return archived ? '' : ARCHIVE_FIRST;
}

function Actions(props: DangerZoneSectionProps & { reasonId: string }) {
  const { agent, isDefault, reasonId, onArchive, onUnarchive, onDelete } = props;
  const archived = agent.status === 'archived';
  return (
    <div className="danger-zone-actions">
      <Action
        label={archived ? 'Unarchive agent' : 'Archive agent'}
        disabled={isDefault && !archived}
        describedBy={reasonId}
        onClick={archived ? onUnarchive : onArchive}
      />
      <Action
        label="Delete permanently…"
        disabled={!archived || isDefault}
        describedBy={reasonId}
        danger
        onClick={onDelete}
      />
    </div>
  );
}

function Intro({ agent }: { agent: Agent }) {
  if (agent.status !== 'archived') {
    return (
      <p className="settings-help">
        Archiving stops messages, routines and mentions. You can unarchive an agent later.
      </p>
    );
  }
  return (
    <p className="settings-help">
      {formatHandle(agent.handle)} is archived. Unarchive it to use it again, or delete it
      permanently.
    </p>
  );
}

export const DEFAULT_AGENT_HELP =
  "Messages from Slack, Teams, SMS or email that don't @mention an agent go to your default agent.";

export interface DefaultAgentSectionProps {
  agent: Agent;
  isDefault: boolean;
  onMakeDefault: () => void;
}

function useFocusNoteWhenMadeDefault(isDefault: boolean) {
  const noteRef = useRef<HTMLParagraphElement>(null);
  const wasDefault = useRef(isDefault);
  useEffect(() => {
    if (isDefault && !wasDefault.current) noteRef.current?.focus();
    wasDefault.current = isDefault;
  }, [isDefault]);
  return noteRef;
}

function DefaultControl(props: { isDefault: boolean; helpId: string; onMakeDefault: () => void }) {
  const noteRef = useFocusNoteWhenMadeDefault(props.isDefault);
  if (props.isDefault) {
    return (
      <p ref={noteRef} role="status" tabIndex={-1} className="settings-help">
        This is your default agent.
      </p>
    );
  }
  return (
    <button
      type="button"
      className="button"
      aria-describedby={props.helpId}
      onClick={props.onMakeDefault}
    >
      Make default agent
    </button>
  );
}

export function DefaultAgentSection(props: DefaultAgentSectionProps) {
  const helpId = useId();
  if (props.agent.status === 'archived') return null;
  return (
    <section className="settings-section" aria-labelledby="default-agent-heading">
      <h3 id="default-agent-heading" tabIndex={-1} data-panel-section="default-agent">
        Default agent
      </h3>
      <DefaultControl
        key={props.agent.id}
        isDefault={props.isDefault}
        helpId={helpId}
        onMakeDefault={props.onMakeDefault}
      />
      <p id={helpId} className="settings-help">
        {DEFAULT_AGENT_HELP}
      </p>
    </section>
  );
}

export function DangerZoneSection(props: DangerZoneSectionProps) {
  const reasonId = useId();
  const reason = reasonOf(props.agent.status === 'archived', props.isDefault);
  return (
    <section className="settings-section danger-zone" aria-labelledby="danger-zone-heading">
      <h3 id="danger-zone-heading" tabIndex={-1} data-panel-section="danger">
        Danger zone
      </h3>
      <Intro agent={props.agent} />
      <Actions {...props} reasonId={reasonId} />
      {reason && (
        <p id={reasonId} className="settings-help">
          {reason}
        </p>
      )}
      {props.error && (
        <p role="alert" className="field-error">
          {props.error}
        </p>
      )}
    </section>
  );
}
