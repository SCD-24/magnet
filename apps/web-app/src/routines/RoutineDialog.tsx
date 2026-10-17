import { useMemo, type FormEvent } from 'react';
import { SettingsModal } from '../account/SettingsModal';
import type { RoutineJson, RoutinesApi } from '../routinesApi';
import { SchedulePreview, ScheduleFields } from './RoutineScheduleFields';
import { timezoneOptions } from './schedulePresets';
import { useRoutineForm, type RoutineForm } from './useRoutineForm';

const NAME_MAX = 120;
const NAME_SLACK = 20;
const NAME_ERROR_ID = 'routine-name-error';
const PROMPT_ERROR_ID = 'routine-prompt-error';
const TIMEZONE_ERROR_ID = 'routine-timezone-error';
const FORM_ERROR_ID = 'routine-form-error';

/** Props of RoutineDialog. */
export interface RoutineDialogProps {
  api: Pick<RoutinesApi, 'createRoutine' | 'updateRoutine'>;
  agentId: string;
  /** The routine to edit; omit to create a new one. */
  routine?: RoutineJson;
  onUnauthorized: () => void;
  onClose: () => void;
  /** Called with the routine once it was created or saved. */
  onSaved: (routine: RoutineJson) => void;
  /** Called when the routine was changed elsewhere, so the list can refetch. */
  onStale: () => void;
}

function describedBy(error: string | undefined, id: string): string | undefined {
  return error ? id : undefined;
}

function NameField({ form }: { form: RoutineForm }) {
  const error = form.errors.name;
  return (
    <div className="field">
      <label htmlFor="routine-name">Name</label>
      <input
        id="routine-name"
        type="text"
        value={form.name}
        maxLength={NAME_MAX + NAME_SLACK}
        autoComplete="off"
        disabled={form.submitting}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(error, NAME_ERROR_ID)}
        onChange={(event) => form.setName(event.target.value)}
      />
      <p id={NAME_ERROR_ID} role="alert" className="field-error">
        {error}
      </p>
    </div>
  );
}

function PromptField({ form }: { form: RoutineForm }) {
  const error = form.errors.prompt;
  return (
    <div className="field">
      <label htmlFor="routine-prompt">Prompt</label>
      <textarea
        id="routine-prompt"
        rows={4}
        value={form.prompt}
        disabled={form.submitting}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(error, PROMPT_ERROR_ID)}
        onChange={(event) => form.setPrompt(event.target.value)}
      />
      <p id={PROMPT_ERROR_ID} role="alert" className="field-error">
        {error}
      </p>
    </div>
  );
}

function TimezoneField({ form }: { form: RoutineForm }) {
  const options = useMemo(() => timezoneOptions(form.timezone), [form.timezone]);
  const error = form.errors.timezone;
  return (
    <div className="field">
      <label htmlFor="routine-timezone">Timezone</label>
      <select
        id="routine-timezone"
        value={form.timezone}
        disabled={form.submitting}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(error, TIMEZONE_ERROR_ID)}
        onChange={(event) => form.setTimezone(event.target.value)}
      >
        {options.map((zone) => (
          <option key={zone}>{zone}</option>
        ))}
      </select>
      <p id={TIMEZONE_ERROR_ID} role="alert" className="field-error">
        {error}
      </p>
    </div>
  );
}

function EnabledField({ form }: { form: RoutineForm }) {
  return (
    <div className="field routine-enabled">
      <input
        id="routine-enabled"
        type="checkbox"
        checked={form.enabled}
        disabled={form.submitting}
        onChange={(event) => form.setEnabled(event.target.checked)}
      />
      <label htmlFor="routine-enabled">Enabled</label>
    </div>
  );
}

function EventTrigger({ routine }: { routine: RoutineJson }) {
  return (
    <div className="field">
      <p className="new-agent-label">Runs when</p>
      <code className="routine-trigger" aria-label="Event trigger">
        {JSON.stringify(routine.event_filter)}
      </code>
      <p className="settings-help">Triggers cannot be changed here. Ask this agent in chat.</p>
    </div>
  );
}

function ScheduleSection({ form }: { form: RoutineForm }) {
  return (
    <>
      <ScheduleFields
        schedule={form.schedule}
        cron={form.cron}
        disabled={form.submitting}
        error={form.errors.schedule}
        onChange={form.setSchedule}
      />
      <TimezoneField form={form} />
      <SchedulePreview cron={form.cron} timezone={form.timezone} />
      <EnabledField form={form} />
    </>
  );
}

function Actions({ form, onClose }: { form: RoutineForm; onClose: () => void }) {
  const idle = form.editing ? 'Save' : 'Create';
  const busy = form.editing ? 'Saving…' : 'Creating…';
  return (
    <div className="new-agent-actions">
      <button type="button" className="button" onClick={onClose}>
        Cancel
      </button>
      <button type="submit" className="button button-primary" disabled={form.submitting}>
        {form.submitting ? busy : idle}
      </button>
    </div>
  );
}

function TriggerSection(props: { form: RoutineForm; routine?: RoutineJson }) {
  const { form, routine } = props;
  if (form.eventOnly && routine) return <EventTrigger routine={routine} />;
  return <ScheduleSection form={form} />;
}

function RoutineFormView(props: { form: RoutineForm; routine?: RoutineJson; onClose: () => void }) {
  const { form, routine, onClose } = props;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    form.submit();
  };
  return (
    <form
      className="new-agent routine-dialog"
      onSubmit={submit}
      aria-busy={form.submitting}
      noValidate
    >
      <NameField form={form} />
      <PromptField form={form} />
      <TriggerSection form={form} routine={routine} />
      <p id={FORM_ERROR_ID} role="alert" className="field-error routine-banner">
        {form.banner}
      </p>
      <Actions form={form} onClose={onClose} />
    </form>
  );
}

/**
 * Modal to create a schedule routine or edit an existing one. An event routine can only have its
 * name and prompt changed; its trigger is shown read-only.
 * @param props - the client, the agent, the routine to edit and the callbacks.
 * @returns the modal.
 */
export function RoutineDialog(props: RoutineDialogProps) {
  const { api, agentId, routine, onUnauthorized, onClose, onSaved, onStale } = props;
  const form = useRoutineForm({ api, agentId, routine, onUnauthorized, onSaved, onStale });
  return (
    <SettingsModal
      title={routine ? 'Edit routine' : 'New routine'}
      closeLabel="Close"
      className="new-agent-modal routine-dialog-modal"
      initialFocus="#routine-name"
      onClose={onClose}
    >
      <RoutineFormView form={form} routine={routine} onClose={onClose} />
    </SettingsModal>
  );
}
