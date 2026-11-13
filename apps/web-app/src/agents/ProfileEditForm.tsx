import type { FormEvent, KeyboardEvent, ReactNode, RefObject } from 'react';
import { AutoTextarea } from './AutoTextarea';
import { AGENT_INSTRUCTIONS_MAX, AGENT_TITLE_MAX, type ProfileField } from './profileDraft';
import type { ProfileEditor } from './useProfileEditor';

const CONFLICT_TEXT =
  'This agent was changed elsewhere. Your edits are kept: review them and save again.';
const FAILED_TEXT = 'Could not save the profile.';
const DESCRIPTION_PLACEHOLDER = 'What this agent is for, in one line';
const INSTRUCTIONS_HELP =
  'The agent follows these on every turn. Changes apply from its next turn.';
const INSTRUCTIONS_HELP_ID = 'profile-instructions-help';
/** The instructions counter appears from here, and turns to a warning at INSTRUCTIONS_WARN_AT. */
const INSTRUCTIONS_COUNTER_FROM = 30000;
const INSTRUCTIONS_WARN_AT = 32000;
const DESCRIPTION_LINES = { minLines: 2, maxLines: 4 };
const INSTRUCTIONS_LINES = { minLines: 6, maxLines: 16, mobileMaxLines: 10 };

interface FieldProps {
  editor: ProfileEditor;
  field: ProfileField;
  label: string;
  /** Character limit shown as a counter; none for a field without one. */
  max?: number;
  /** Text length as the limit counts it. */
  used?: number;
  /** The counter shows only from this length; always when absent. */
  counterFrom?: number;
  /** The counter turns to a warning from this length. */
  warnAt?: number;
  /** Helper text under the control, tied to it with aria-describedby. */
  help?: { id: string; text: string };
  control: (props: ControlProps) => ReactNode;
}

interface ControlProps {
  value: string;
  disabled: boolean;
  invalid: boolean;
  describedBy: string | undefined;
  onChange: (value: string) => void;
}

function errorOf(editor: ProfileEditor, field: ProfileField): string | undefined {
  return field === 'description' ? undefined : editor.errors[field];
}

interface CounterProps {
  id: string;
  used: number;
  max: number;
  warnAt?: number;
}

function Counter({ id, used, max, warnAt }: CounterProps) {
  const warn = warnAt !== undefined && used >= warnAt && used <= max;
  return (
    <span
      id={id}
      className="profile-counter"
      data-warn={warn || undefined}
      data-over={used > max || undefined}
    >
      {`${used.toLocaleString('en-US')} / ${max.toLocaleString('en-US')}`}
    </span>
  );
}

function FieldError({ id, text }: { id: string; text?: string }) {
  if (!text) return null;
  return (
    <p id={id} className="field-error" role="alert">
      {text}
    </p>
  );
}

interface NotesProps {
  help?: { id: string; text: string };
  counter?: CounterProps;
  error?: string;
  errorId: string;
}

function FieldNotes({ help, counter, error, errorId }: NotesProps) {
  return (
    <>
      {help && (
        <p id={help.id} className="settings-help">
          {help.text}
        </p>
      )}
      {counter && <Counter {...counter} />}
      <FieldError id={errorId} text={error} />
    </>
  );
}

function Field(props: FieldProps) {
  const { editor, field, label, max, used = 0, counterFrom = 0, warnAt, help, control } = props;
  const error = errorOf(editor, field);
  const countId = `profile-${field}-count`;
  const errorId = `profile-${field}-error`;
  const counted = max !== undefined && used >= counterFrom;
  const counter = counted ? { id: countId, used, max, warnAt } : undefined;
  const describedBy = [help?.id, counter && countId, error && errorId].filter(Boolean).join(' ');
  return (
    <div className="profile-edit-field">
      <label className="field">
        {label}
        {control({
          value: editor.draft[field],
          disabled: editor.saving,
          invalid: Boolean(error),
          describedBy: describedBy || undefined,
          onChange: (value) => editor.setField(field, value),
        })}
      </label>
      <FieldNotes help={help} counter={counter} error={error} errorId={errorId} />
    </div>
  );
}

function textareaProps({ value, disabled, invalid, describedBy, onChange }: ControlProps) {
  return {
    value,
    disabled,
    onChange,
    'aria-invalid': invalid,
    'aria-describedby': describedBy,
  };
}

function descriptionControl(props: ControlProps) {
  return (
    <AutoTextarea
      {...DESCRIPTION_LINES}
      {...textareaProps(props)}
      placeholder={DESCRIPTION_PLACEHOLDER}
    />
  );
}

function instructionsControl(props: ControlProps) {
  return <AutoTextarea {...INSTRUCTIONS_LINES} {...textareaProps(props)} />;
}

function titleControl(titleInput: RefObject<HTMLInputElement | null>) {
  return function Control({ value, disabled, invalid, describedBy, onChange }: ControlProps) {
    return (
      <input
        ref={titleInput}
        type="text"
        value={value}
        disabled={disabled}
        aria-invalid={invalid}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  };
}

/**
 * The version-conflict note. The live region is mounted (empty) with the form and only its text
 * changes on a 409: screen readers skip a live region that appears already holding its text.
 */
function ConflictStatus({ editor }: { editor: ProfileEditor }) {
  return (
    <p className="settings-help profile-conflict" role="status">
      {editor.notice === 'conflict' ? CONFLICT_TEXT : ''}
    </p>
  );
}

function Notice({ editor }: { editor: ProfileEditor }) {
  if (editor.notice !== 'failed') return null;
  return (
    <div className="profile-failed">
      <p className="field-error" role="alert">
        {FAILED_TEXT}
      </p>
      <button type="button" className="button button-sm" onClick={editor.save}>
        Retry
      </button>
    </div>
  );
}

function Footer({ editor }: { editor: ProfileEditor }) {
  return (
    <div className="profile-footer">
      <button type="button" className="button" disabled={editor.saving} onClick={editor.cancel}>
        Cancel
      </button>
      <button type="submit" className="button button-primary" disabled={!editor.canSave}>
        {editor.saving ? 'Saving…' : 'Save profile'}
      </button>
    </div>
  );
}

interface EditProps {
  editor: ProfileEditor;
  titleInput: RefObject<HTMLInputElement | null>;
}

function InstructionsField({ editor }: { editor: ProfileEditor }) {
  if (!editor.withInstructions) return null;
  return (
    <Field
      editor={editor}
      field="instructions"
      label="Instructions"
      max={AGENT_INSTRUCTIONS_MAX}
      used={editor.draft.instructions.length}
      counterFrom={INSTRUCTIONS_COUNTER_FROM}
      warnAt={INSTRUCTIONS_WARN_AT}
      help={{ id: INSTRUCTIONS_HELP_ID, text: INSTRUCTIONS_HELP }}
      control={instructionsControl}
    />
  );
}

function EditFields({ editor, titleInput }: EditProps) {
  return (
    <>
      <Field
        editor={editor}
        field="title"
        label="Title"
        max={AGENT_TITLE_MAX}
        used={editor.draft.title.trim().length}
        control={titleControl(titleInput)}
      />
      <Field editor={editor} field="description" label="Description" control={descriptionControl} />
      <InstructionsField editor={editor} />
    </>
  );
}

/**
 * Escape leaves a clean draft (back to read mode) and never closes the panel: with unsaved edits
 * it does nothing, so the text is kept. Cmd/Ctrl+Enter saves from any field.
 */
function handleKey(event: KeyboardEvent<HTMLFormElement>, editor: ProfileEditor): void {
  if (event.nativeEvent.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    if (!editor.dirty && !editor.saving) editor.cancel();
  } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    editor.save();
  }
}

/**
 * The profile edit form: title, description and instructions with counters, a Cancel / Save
 * footer, Escape and Cmd/Ctrl+Enter keys.
 * @param props - the editor and the title input ref (focused when editing starts).
 * @returns the form.
 */
export function ProfileEditForm({ editor, titleInput }: EditProps) {
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    editor.save();
  };
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- keys of the fields inside bubble to the form
    <form
      className="profile-form"
      onSubmit={submit}
      onKeyDown={(event) => handleKey(event, editor)}
      aria-busy={editor.saving}
    >
      <EditFields editor={editor} titleInput={titleInput} />
      <ConflictStatus editor={editor} />
      <Notice editor={editor} />
      <Footer editor={editor} />
    </form>
  );
}
