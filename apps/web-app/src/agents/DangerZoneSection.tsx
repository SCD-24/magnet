import { useId } from 'react';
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
