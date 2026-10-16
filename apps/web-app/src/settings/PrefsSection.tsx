import { useMemo, useState } from 'react';
import type { Agent, Api } from '../api';
import { formatHandle } from '../chat/handle';
import { batchChoices, batchLabel, timeZones, type PrefsErrors, type PrefsForm } from './prefs';
import { usePrefsEditor, type PrefsEditor } from './usePrefsEditor';

/** Props of PrefsSection. */
export interface PrefsSectionProps {
  api: Api;
  agents: Agent[];
  onUnauthorized: () => void;
}

interface FieldsProps {
  form: PrefsForm;
  errors: PrefsErrors;
  edit: PrefsEditor['edit'];
  /** True while a save is in flight; fields are disabled. */
  busy: boolean;
}

function FieldError({ id, text }: { id: string; text?: string }) {
  if (!text) return null;
  return (
    <p id={id} className="field-error" role="alert">
      {text}
    </p>
  );
}

interface TimeFieldProps {
  label: string;
  value: string;
  invalid: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}

function TimeField({ label, value, invalid, disabled, onChange }: TimeFieldProps) {
  return (
    <label className="field">
      {label}
      <input
        type="time"
        disabled={disabled}
        value={value}
        aria-invalid={invalid}
        aria-describedby={invalid ? 'quiet-error' : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function QuietRange({ form, errors, edit, busy }: FieldsProps) {
  const invalid = Boolean(errors.quiet);
  return (
    <div className="settings-row">
      <TimeField
        label="From"
        value={form.start}
        invalid={invalid}
        disabled={busy}
        onChange={(start) => edit({ start })}
      />
      <TimeField
        label="To"
        value={form.end}
        invalid={invalid}
        disabled={busy}
        onChange={(end) => edit({ end })}
      />
    </div>
  );
}

function QuietHours(props: FieldsProps) {
  const { errors } = props;
  return (
    <fieldset className="settings-fieldset">
      <legend>Quiet hours</legend>
      <QuietRange {...props} />
      <p className="settings-help">Leave both empty to get notifications at any time.</p>
      <FieldError id="quiet-error" text={errors.quiet} />
    </fieldset>
  );
}

function ZoneSelect({ form, errors, edit, busy }: FieldsProps) {
  const zones = useMemo(() => timeZones(form.timezone), [form.timezone]);
  return (
    <div>
      <label className="field">
        Time zone
        <select
          value={form.timezone}
          disabled={busy}
          aria-invalid={Boolean(errors.timezone)}
          aria-describedby={errors.timezone ? 'zone-error' : undefined}
          onChange={(event) => edit({ timezone: event.target.value })}
        >
          {zones.map((zone) => (
            <option key={zone} value={zone}>
              {zone}
            </option>
          ))}
        </select>
      </label>
      <FieldError id="zone-error" text={errors.timezone} />
    </div>
  );
}

function BatchSelect({ form, edit, busy }: FieldsProps) {
  return (
    <label className="field">
      Batch notifications every
      <select
        value={form.batchSecs}
        disabled={busy}
        onChange={(event) => edit({ batchSecs: Number(event.target.value) })}
      >
        {batchChoices(form.batchSecs).map((secs) => (
          <option key={secs} value={secs}>
            {batchLabel(secs)}
          </option>
        ))}
      </select>
    </label>
  );
}

function Fields(props: FieldsProps) {
  return (
    <>
      <QuietHours {...props} />
      <ZoneSelect {...props} />
      <BatchSelect {...props} />
    </>
  );
}

interface EditorProps {
  api: Api;
  agentId: string;
  onUnauthorized: () => void;
}

function PrefsEditorForm({ api, agentId, onUnauthorized }: EditorProps) {
  const editor = usePrefsEditor(api, agentId, onUnauthorized);
  const { form, errors, edit } = editor;
  const submit = (event: { preventDefault: () => void }): void => {
    event.preventDefault();
    editor.save();
  };
  return (
    <form onSubmit={submit} aria-busy={editor.saving}>
      {form && <Fields form={form} errors={errors} edit={edit} busy={editor.saving} />}
      <FieldError id="form-error" text={errors.form} />
      <button type="submit" className="button button-primary" disabled={!form || editor.saving}>
        Save notification settings
      </button>
      <p role="status" className="settings-status">
        {editor.status}
      </p>
    </form>
  );
}

interface AgentSelectProps {
  agents: Agent[];
  value: string;
  onChange: (id: string) => void;
}

function AgentSelect({ agents, value, onChange }: AgentSelectProps) {
  return (
    <label className="field">
      Agent
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {agents.map((agent) => (
          <option key={agent.id} value={agent.id}>
            {formatHandle(agent.handle)}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * Per-agent notification settings: quiet hours, time zone and batching.
 * @param props - backend, agents and unauthorized handler.
 * @returns the section.
 */
export function PrefsSection({ api, agents, onUnauthorized }: PrefsSectionProps) {
  const [agentId, setAgentId] = useState(agents[0]?.id ?? '');
  const empty = agentId === '';
  return (
    <section
      id="notifications-per-agent"
      className="settings-section"
      aria-labelledby="prefs-heading"
    >
      <h3 id="prefs-heading">Notifications per agent</h3>
      {empty && <p className="settings-help">You have no agents yet.</p>}
      {!empty && <AgentSelect agents={agents} value={agentId} onChange={setAgentId} />}
      {!empty && (
        <PrefsEditorForm
          key={agentId}
          api={api}
          agentId={agentId}
          onUnauthorized={onUnauthorized}
        />
      )}
    </section>
  );
}
