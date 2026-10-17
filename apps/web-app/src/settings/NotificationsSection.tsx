import { useMemo } from 'react';
import type { Agent, Api } from '../api';
import { formatHandle } from '../chat/handle';
import { batchChoices, batchLabel, timeZones, type PrefsErrors, type PrefsForm } from './prefs';
import { usePrefsEditor, type PrefsEditor } from './usePrefsEditor';

/** Props of NotificationsSection. */
export interface NotificationsSectionProps {
  api: Api;
  agent: Agent;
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
    <form onSubmit={submit} aria-busy={editor.saving} data-dirty={editor.dirty}>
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

/**
 * Notification settings of one agent: quiet hours, time zone and batching. The editor is keyed by
 * agent, so switching agents shows the loading state and then that agent's own values.
 * @param props - backend, the agent and unauthorized handler.
 * @returns the section.
 */
export function NotificationsSection({ api, agent, onUnauthorized }: NotificationsSectionProps) {
  return (
    <section className="settings-section" aria-labelledby="notifications-heading">
      <h3 id="notifications-heading" tabIndex={-1} data-panel-section="notifications">
        {`Notifications for ${formatHandle(agent.handle)}`}
      </h3>
      <PrefsEditorForm
        key={agent.id}
        api={api}
        agentId={agent.id}
        onUnauthorized={onUnauthorized}
      />
    </section>
  );
}
