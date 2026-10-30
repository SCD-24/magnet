import { useEffect, useId, useRef } from 'react';
import type { Agent } from '../api';
import { DEFAULT_AGENT_REASON } from '../chat/defaultAgentReason';
import { formatHandle } from '../chat/handle';

/** Why Delete is off while the agent is active. */
export const ARCHIVE_FIRST = 'Archive this agent first; only archived agents can be deleted.';

/** Props of DangerZoneSection. */
export interface DangerZoneSectionProps {
  agent: Agent;
  /** Whether this is the user's first agent. */
  isDefault: boolean;
  /** Why the last archive or unarchive failed; empty when it did not. */
  error: string;
  onArchive: () => void;
  onUnarchive: () => void;
  /** Opens the permanent-delete confirmation. */
  onDelete: () => void;
}

interface ActionProps {
  label: string;
  disabled: boolean;
  describedBy?: string;
  danger?: boolean;
  onClick: () => void;
}

/** A button that stays focusable while off, so its reason can be read. */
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

/** Help under the Make default agent button. */
export const DEFAULT_AGENT_HELP =
  "Messages from Slack, Teams, SMS or email that don't @mention an agent go to your default agent.";

/** Props of DefaultAgentSection. */
export interface DefaultAgentSectionProps {
  agent: Agent;
  /** Whether this is the user's default agent. */
  isDefault: boolean;
  onMakeDefault: () => void;
}

/**
 * Focuses the default note once this agent turns default, so the change is announced. A note
 * that is already default on first render does not take focus.
 * @param isDefault - whether this agent is the default now.
 * @returns the ref for the note element.
 */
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

/**
 * Overview section outside the Danger zone: a Make default agent button for an active agent, or
 * a note that it already is the default. Archived agents get neither.
 * A failed make-default is reported by the Danger zone, which shows the lifecycle's last failure.
 * @param props - the agent, its default flag and the callback.
 * @returns the section, or nothing for an archived agent.
 */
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

/**
 * Overview section with the agent's lifecycle actions: Archive or Unarchive and a permanent
 * Delete that works only on an archived agent. Off actions say why.
 * @param props - the agent, its default flag, the last failure and the callbacks.
 * @returns the section.
 */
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
